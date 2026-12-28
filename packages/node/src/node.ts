import { Context, Effect, Layer, Semaphore } from "effect"
import { BaseCommon } from "@tevm/effect"
import { chainConfigForId, effectiveGasPrice, replayRulesAt } from "@tevm/effect/replay"
import {
  NodeReadError,
  type Bytes32,
  type EthAddress,
  type HexString,
  type NodeMode,
} from "@stax/core"
import {
  DEFAULT_MAX_FEE_PER_GAS,
  DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
  computeCanonicalEnvelopeDigest,
  computeTxDigest,
  createSimulationAttestation,
  normalizeTransactionEnvelope,
  trustTierFor,
  type AssetDelta,
  type SimulationExecutionKind,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
  type TransactionRequest,
} from "@stax/services"
import {
  ExecutionEngine,
  type BlockEnv,
  type ExecutionEngineShape,
  type ExecutionResult,
} from "./execution-engine.ts"
import {
  EpochStateCache,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
  type NodeReadTarget,
} from "./router.ts"
import {
  MemoryState,
  OverlayState,
  ZERO_BYTES32,
  fetchUpstreamHeader,
  memoryBaseState,
  pinnedUpstreamState,
  sealLocalHeader,
  type BlockHeader,
  type GenesisAlloc,
  type UpstreamRpc,
} from "./world-state.ts"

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
  /**
   * `trusted_local`: number of the local genesis block.
   * `trusted_fork`: number of the upstream block to pin. Required in that mode.
   */
  readonly forkBlockNumber?: bigint
  readonly attestationSecret?: string
  /** Genesis allocation of a `trusted_local` chain: balances, nonces, code, and storage. */
  readonly initialAccounts?: GenesisAlloc
  /** Upstream JSON-RPC port. Required in `trusted_fork` mode. */
  readonly upstream?: UpstreamRpc
  /** Local chain only. Defaults to 0 wei. */
  readonly baseFeePerGas?: bigint
  /** Local chain only. Unix seconds of the genesis block. */
  readonly genesisTimestamp?: bigint
}

/** State changes applied to one simulation only. A receipt that used any is never signable. */
export interface SimulationStateOverrides {
  readonly balances?: Readonly<Record<string, bigint>>
  readonly code?: Readonly<Record<string, HexString>>
  /** Per address, 32-byte hex slot to 32-byte hex value. */
  readonly storage?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Value the `NUMBER` opcode returns. */
  readonly blockNumber?: bigint
}

export interface SimulationOptions {
  readonly nowMs?: number
  readonly overrides?: SimulationStateOverrides
}

/** Everything one real execution produced, plus the receipt attesting to it. */
export interface SimulationOutcome {
  readonly receipt: SimulationReceipt
  readonly execution: ExecutionResult
  /** Header of the block whose state the transaction executed against. */
  readonly header: BlockHeader
  /** Value of the `NUMBER` opcode during execution. */
  readonly executionBlockNumber: bigint
  readonly gasPriceWei: bigint
  /** `execution.gasUsed * gasPriceWei`. */
  readonly feeWei: bigint
  readonly senderBalanceBeforeWei: bigint
  readonly senderNonceBefore: bigint
  /** `gasLimit * maxFeePerGas + value`: what the sender must hold for a block to include it. */
  readonly requiredBalanceWei: bigint
  /** Why `receipt.succeeded` is false. Absent on success. */
  readonly failure?: string
}

export interface CallRequest {
  readonly from?: EthAddress
  readonly to: EthAddress
  readonly data: HexString
  readonly valueWei?: bigint
  readonly gasLimit?: bigint
}

export interface StaxNodeShape {
  readonly chainId: number
  readonly mode: NodeMode
  readonly forkBlockNumber: bigint
  readonly epoch: () => Effect.Effect<number>
  /** Header of the block whose state reads and simulations use. */
  readonly head: () => Effect.Effect<BlockHeader, NodeReadError>
  readonly blockHash: () => Effect.Effect<Bytes32, NodeReadError>
  readonly route: (request: NodeReadRequest) => Effect.Effect<NodeReadTarget>
  readonly advanceEpoch: () => Effect.Effect<number, NodeReadError>
  readonly resetFork: () => Effect.Effect<number, NodeReadError>
  readonly getAccount: (address: EthAddress) => Effect.Effect<AccountSnapshot, NodeReadError>
  readonly getBytecode: (
    address: EthAddress,
  ) => Effect.Effect<{ readonly bytecode: HexString; readonly target: NodeReadTarget }, NodeReadError>
  readonly getStorageAt: (address: EthAddress, slot: Bytes32) => Effect.Effect<Bytes32, NodeReadError>
  readonly deployBytecode: (address: EthAddress, bytecode: HexString) => Effect.Effect<void, NodeReadError>
  readonly setBalance: (address: EthAddress, balanceWei: bigint) => Effect.Effect<void, NodeReadError>
  readonly setStorageAt: (address: EthAddress, slot: Bytes32, value: Bytes32) => Effect.Effect<void, NodeReadError>
  /** Read-only `eth_call` against the current state. Charges no fee and checks no nonce. */
  readonly call: (request: CallRequest) => Effect.Effect<ExecutionResult, NodeReadError>
  /** Executes `tx` in the EVM without committing, and returns the full result. */
  readonly simulate: (
    tx: TransactionRequest,
    options?: SimulationOptions,
  ) => Effect.Effect<SimulationOutcome, NodeReadError>
  readonly simulateBeforeSign: (
    tx: TransactionRequest,
    nowMs?: number,
  ) => Effect.Effect<SimulationReceipt, NodeReadError>
  readonly simulateTransaction: (
    tx: TransactionRequest,
    nowMs?: number,
  ) => Effect.Effect<SimulationReceipt, NodeReadError>
  /**
   * Executes `tx` and commits its state changes, nonce increment, and gas fee to the local
   * state, then mines a block. A reverted transaction still pays gas, as on a real chain.
   */
  readonly executeTransaction: (
    tx: TransactionRequest,
    nowMs?: number,
  ) => Effect.Effect<SimulationOutcome, NodeReadError>
}

export class StaxNode extends Context.Service<StaxNode, StaxNodeShape>()("@stax/node/StaxNode") {}

/** Reference layer descriptor anchoring @tevm/effect BaseCommon. */
export const TevmBaseCommonLayer = BaseCommon

const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const UINT256_MAX = (1n << 256n) - 1n
const LOCAL_BLOCK_GAS_LIMIT = 30_000_000n
const LOCAL_BLOCK_SECONDS = 2n
const LOCAL_GENESIS_TIMESTAMP = 1_750_000_000n
const LOCAL_COINBASE: EthAddress = "0x4200000000000000000000000000000000000011"
const CALL_DEFAULT_FROM: EthAddress = `0x${"00".repeat(20)}`

function fail(method: string, reason: string): Effect.Effect<never, NodeReadError> {
  return Effect.fail(new NodeReadError({ method, reason }))
}

function normalizeAddress(method: string, addr: EthAddress): Effect.Effect<EthAddress, NodeReadError> {
  return ADDRESS_RE.test(addr) ? Effect.succeed(addr.toLowerCase()) : fail(method, `Invalid address: ${addr}`)
}

function parseWord(method: string, what: string, raw: Bytes32): Effect.Effect<bigint, NodeReadError> {
  return BYTES32_RE.test(raw) ? Effect.succeed(BigInt(raw)) : fail(method, `Invalid 32-byte ${what}: ${raw}`)
}

function wordHex(value: bigint): Bytes32 {
  return `0x${value.toString(16).padStart(64, "0")}`
}

function assertSafeInteger(
  value: number,
  method: string,
  field: string,
  min: number,
): Effect.Effect<number, NodeReadError> {
  return Number.isSafeInteger(value) && value >= min
    ? Effect.succeed(value)
    : fail(method, `Invalid ${field}: expected safe integer >= ${min}, got ${String(value)}`)
}

function toNodeError(method: string) {
  return (err: unknown) =>
    new NodeReadError({ method, reason: err instanceof Error ? err.message : String(err) })
}

/**
 * Builds a node on a real `ExecutionEngine`.
 *
 * - `trusted_local`: a local development chain. Genesis comes from `initialAccounts`.
 *   Receipts are `local_evm`, tier `T0`.
 * - `trusted_fork`: an upstream chain pinned at the hash of block `forkBlockNumber`.
 *   Receipts are `local_fork_lazy`, tier `T1` while the local state equals the pinned
 *   block, and `T0` once any local write or override exists.
 * - `light_client`: routing only. Simulation fails, because no verified-state execution
 *   backend exists yet.
 *
 * @throws {Error} on an invalid configuration.
 */
export function makeStaxNode(config: StaxNodeConfig, engine: ExecutionEngineShape): StaxNodeShape {
  const chainId = config.chainId ?? 8453
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`Invalid StaxNode chainId: ${String(chainId)}`)
  }
  const forkBlockNumber = config.forkBlockNumber ?? 25_000_000n
  if (forkBlockNumber < 0n) {
    throw new Error(`Invalid StaxNode forkBlockNumber: ${forkBlockNumber.toString()}`)
  }
  const isFork = config.mode === "trusted_fork"
  const isLocal = config.mode === "trusted_local"
  if (isFork) {
    if (config.upstream === undefined) {
      throw new Error("StaxNode trusted_fork mode needs an upstream RPC to read real block headers and state")
    }
    if (config.forkBlockNumber === undefined) {
      throw new Error("StaxNode trusted_fork mode needs forkBlockNumber, the upstream block to pin")
    }
    if (config.initialAccounts !== undefined) {
      throw new Error("StaxNode initialAccounts is a local genesis allocation; a fork reads accounts from upstream")
    }
  }
  const baseFeePerGas = config.baseFeePerGas ?? 0n
  const genesisTimestamp = config.genesisTimestamp ?? LOCAL_GENESIS_TIMESTAMP
  if (baseFeePerGas < 0n || genesisTimestamp < 0n) {
    throw new Error("StaxNode baseFeePerGas and genesisTimestamp must be non-negative")
  }

  const cache = new EpochStateCache()
  let receiptSeq = 0

  // --- Local development chain -------------------------------------------------------
  const genesis = MemoryState.fromGenesis(isFork ? undefined : config.initialAccounts)
  const localOverlay = new OverlayState(memoryBaseState(genesis))
  const localHashes = new Map<bigint, Bytes32>()
  const sealLocal = (parentHash: Bytes32, gasUsed: bigint): BlockHeader => {
    const header = sealLocalHeader({
      parentHash,
      stateRoot: localOverlay.stateRoot(genesis),
      number: forkBlockNumber + BigInt(cache.epoch),
      timestamp: genesisTimestamp + LOCAL_BLOCK_SECONDS * BigInt(cache.epoch),
      gasLimit: LOCAL_BLOCK_GAS_LIMIT,
      gasUsed,
      baseFeePerGas,
      coinbase: LOCAL_COINBASE,
    })
    localHashes.set(header.number, header.hash)
    return header
  }
  const genesisHeader = sealLocal(ZERO_BYTES32, 0n)
  let localHead = genesisHeader

  // --- Pinned upstream fork ----------------------------------------------------------
  let pinned: { readonly header: BlockHeader; readonly overlay: OverlayState } | undefined = undefined
  const pin = (): Effect.Effect<{ readonly header: BlockHeader; readonly overlay: OverlayState }, NodeReadError> =>
    Effect.gen(function* () {
      if (pinned !== undefined) return pinned
      const upstream = config.upstream!
      const rawChainId = yield* upstream.request("eth_chainId", [])
      if (typeof rawChainId !== "string" || !/^0x[0-9a-fA-F]+$/.test(rawChainId)) {
        return yield* fail("upstream.eth_chainId", `chain id is not a hex quantity: ${JSON.stringify(rawChainId)}`)
      }
      if (BigInt(rawChainId) !== BigInt(chainId)) {
        return yield* fail(
          "upstream.eth_chainId",
          `upstream is chain ${BigInt(rawChainId).toString()}, node is configured for chain ${chainId}`,
        )
      }
      const header = yield* fetchUpstreamHeader(upstream, forkBlockNumber)
      // Another caller may have pinned, and written to its overlay, during the requests above.
      pinned ??= { header, overlay: new OverlayState(pinnedUpstreamState(upstream, header)) }
      return pinned
    })

  interface ExecContext {
    readonly header: BlockHeader
    readonly overlay: OverlayState
    readonly executionKind: SimulationExecutionKind
    /** True when the state differs from the chain state at `header.hash`. */
    readonly diverged: boolean
    readonly env: BlockEnv
    readonly blockHash: (blockNumber: bigint) => Effect.Effect<Bytes32, NodeReadError>
  }

  const context = (method: string): Effect.Effect<ExecContext, NodeReadError> =>
    Effect.gen(function* () {
      if (isLocal) {
        return {
          header: localHead,
          overlay: localOverlay,
          executionKind: "local_evm" as const,
          diverged: false,
          env: {
            chainId: BigInt(chainId),
            number: localHead.number,
            timestamp: localHead.timestamp,
            gasLimit: localHead.gasLimit,
            coinbase: localHead.coinbase,
            prevRandao: localHead.prevRandao,
            baseFee: localHead.baseFeePerGas,
            hardfork: "cancun" as const,
            p256Verify: false,
            b20: 0 as const,
          },
          blockHash: (n: bigint) => Effect.succeed(localHashes.get(n) ?? ZERO_BYTES32),
        }
      }
      if (isFork) {
        const { header, overlay } = yield* pin()
        const rules = replayRulesAt(chainConfigForId(BigInt(chainId)), header.timestamp)
        const upstream = config.upstream!
        return {
          header,
          overlay,
          executionKind: "local_fork_lazy" as const,
          diverged: !overlay.isEmpty,
          env: {
            chainId: BigInt(chainId),
            number: header.number,
            timestamp: header.timestamp,
            gasLimit: header.gasLimit,
            coinbase: header.coinbase,
            prevRandao: header.prevRandao,
            baseFee: header.baseFeePerGas,
            hardfork: rules.evmFork,
            p256Verify: rules.p256Verify,
            b20: rules.b20 ? rules.b20Version : (0 as const),
          },
          blockHash: (n: bigint) =>
            n === header.number
              ? Effect.succeed(header.hash)
              : Effect.map(fetchUpstreamHeader(upstream, n), (h) => h.hash),
        }
      }
      return yield* fail(
        method,
        "light_client mode has no verified-state execution backend; use trusted_local or trusted_fork",
      )
    })

  /** Records a local state write: a new local block, or a new epoch over the pinned fork. */
  const mine = (gasUsed: bigint): void => {
    cache.advanceEpoch()
    if (isLocal) localHead = sealLocal(localHead.hash, gasUsed)
  }

  /**
   * Runs state writers one at a time. `executeTransaction` awaits between reading the
   * pre-state and committing, so an interleaved writer would be lost or half applied.
   * Not reentrant: a serialized writer must not call another one.
   */
  const writeLock = Semaphore.makeUnsafe(1)
  const serialized = writeLock.withPermits(1)

  const immutableCodeKey = (blockHash: Bytes32, addr: EthAddress): string =>
    formatImmutableCacheKey(chainId, blockHash, addr)
  const currentBaseHash = (): Bytes32 | undefined => (isLocal ? genesisHeader.hash : pinned?.header.hash)
  for (const [address, account] of genesis.accounts) {
    if (account.code.length > 2) cache.setImmutable(immutableCodeKey(genesisHeader.hash, address), account.code)
  }

  const route = (request: NodeReadRequest): NodeReadTarget => {
    const overlay = isLocal ? localOverlay : pinned?.overlay
    const baseHash = currentBaseHash()
    const hasLocalCode =
      request.kind === "immutable_bytecode" && overlay !== undefined && overlay.hasLocalAccount(request.address)
    const immKey =
      request.kind === "immutable_bytecode"
        ? baseHash === undefined
          ? ""
          : immutableCodeKey(baseHash, request.address)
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
      inImmutableCache: !hasLocalCode && immKey.length > 0 && cache.getImmutable(immKey) !== undefined,
      inEpochCache: mutKey.length > 0 && cache.getMutable(mutKey) !== undefined,
    })
  }

  const applyOverrides = (
    overlay: OverlayState,
    overrides: SimulationStateOverrides,
  ): Effect.Effect<void, NodeReadError> =>
    Effect.gen(function* () {
      const method = "simulate.overrides"
      for (const [rawAddress, balance] of Object.entries(overrides.balances ?? {})) {
        const address = yield* normalizeAddress(method, rawAddress)
        if (balance < 0n || balance > UINT256_MAX) return yield* fail(method, `Invalid balance override for ${address}`)
        yield* overlay.patchAccount(address, { balance })
      }
      for (const [rawAddress, code] of Object.entries(overrides.code ?? {})) {
        const address = yield* normalizeAddress(method, rawAddress)
        if (!HEX_BYTES_RE.test(code)) return yield* fail(method, `Invalid hex bytecode override for ${address}`)
        yield* overlay.patchAccount(address, { code })
      }
      for (const [rawAddress, slots] of Object.entries(overrides.storage ?? {})) {
        const address = yield* normalizeAddress(method, rawAddress)
        for (const [slot, value] of Object.entries(slots)) {
          overlay.setStorage(
            address,
            yield* parseWord(method, "storage slot", slot),
            yield* parseWord(method, "storage value", value),
          )
        }
      }
    })

  const hasOverrides = (o: SimulationStateOverrides | undefined): o is SimulationStateOverrides =>
    o !== undefined &&
    (o.blockNumber !== undefined ||
      Object.keys(o.balances ?? {}).length > 0 ||
      Object.keys(o.code ?? {}).length > 0 ||
      Object.keys(o.storage ?? {}).length > 0)

  interface Prepared {
    readonly ctx: ExecContext
    readonly overlay: OverlayState
    readonly env: BlockEnv
    readonly from: EthAddress
    readonly to: EthAddress
    readonly simulatedAtMs: number
    readonly expiresAt: number
    readonly gasPriceWei: bigint
    /** `maxFeePerGas` the transaction offers. The sender must hold `gasLimit` times this. */
    readonly maxFeeWei: bigint
    readonly overridden: boolean
  }

  /** Validates `tx` against the chain rules that apply before any opcode runs. */
  const prepare = (
    method: string,
    tx: TransactionRequest,
    options: SimulationOptions | undefined,
  ): Effect.Effect<Prepared, NodeReadError> =>
    Effect.gen(function* () {
      const from = yield* normalizeAddress(method, tx.from)
      const to = yield* normalizeAddress(method, tx.to)
      yield* assertSafeInteger(tx.chainId, method, "chainId", 1)
      yield* assertSafeInteger(tx.nonce, method, "nonce", 0)
      const simulatedAtMs = yield* assertSafeInteger(options?.nowMs ?? Date.now(), method, "nowMs", 0)
      if (tx.expiresAt !== undefined) yield* assertSafeInteger(tx.expiresAt, method, "expiresAt", 0)
      if (!HEX_BYTES_RE.test(tx.data)) return yield* fail(method, `Invalid hex calldata: ${tx.data}`)
      if (
        tx.valueWei < 0n ||
        tx.gasLimit < 0n ||
        (tx.maxFeePerGas !== undefined && tx.maxFeePerGas < 0n) ||
        (tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas < 0n)
      ) {
        return yield* fail(method, "Transaction bigint quantities must be non-negative")
      }
      if (tx.valueWei > UINT256_MAX) return yield* fail(method, "Transaction value exceeds uint256")
      if (tx.chainId !== chainId) {
        return yield* fail(method, `Transaction is for chain ${tx.chainId}, this node executes chain ${chainId}`)
      }
      const expiresAt = tx.expiresAt ?? simulatedAtMs + 60_000
      if (expiresAt < simulatedAtMs) {
        return yield* fail(method, `Transaction expired at ${expiresAt}, now is ${simulatedAtMs}`)
      }

      const ctx = yield* context(method)
      if (
        tx.simulationBlockHash !== undefined &&
        tx.simulationBlockHash.toLowerCase() !== ctx.header.hash
      ) {
        return yield* fail(
          method,
          `Transaction is pinned to block ${tx.simulationBlockHash}, current block is ${ctx.header.hash}`,
        )
      }
      const maxFee = tx.maxFeePerGas ?? DEFAULT_MAX_FEE_PER_GAS
      if (maxFee < ctx.env.baseFee) {
        return yield* fail(
          method,
          `maxFeePerGas ${maxFee.toString()} is below the block base fee ${ctx.env.baseFee.toString()}`,
        )
      }
      const gasPriceWei = effectiveGasPrice(
        ctx.env.baseFee,
        undefined,
        maxFee,
        tx.maxPriorityFeePerGas ?? DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
      )

      const overridden = hasOverrides(options?.overrides)
      const overlay = overridden ? ctx.overlay.fork() : ctx.overlay
      if (overridden) yield* applyOverrides(overlay, options!.overrides!)
      const env =
        options?.overrides?.blockNumber !== undefined
          ? { ...ctx.env, number: options.overrides.blockNumber }
          : ctx.env
      return { ctx, overlay, env, from, to, simulatedAtMs, expiresAt, gasPriceWei, maxFeeWei: maxFee, overridden }
    })

  const runSimulation = (
    method: string,
    tx: TransactionRequest,
    options: SimulationOptions | undefined,
  ): Effect.Effect<{ readonly outcome: SimulationOutcome; readonly prepared: Prepared }, NodeReadError> =>
    Effect.gen(function* () {
      const prepared = yield* prepare(method, tx, options)
      const { ctx, overlay, env, from, to, simulatedAtMs, expiresAt, gasPriceWei } = prepared
      const sender = yield* overlay.account(from)
      if (BigInt(tx.nonce) !== sender.nonce) {
        return yield* fail(
          method,
          `Nonce mismatch: transaction has nonce ${tx.nonce}, account ${from} is at nonce ${sender.nonce.toString()}`,
        )
      }

      // EIP-1559: the sender must hold gasLimit * maxFeePerGas + value to be included, and
      // is debited gasLimit * effectiveGasPrice before execution. Run the EVM with that
      // amount already debited, as a real block does, whenever the transaction is fundable.
      const requiredWei = tx.gasLimit * prepared.maxFeeWei + tx.valueWei
      const upfrontWei = tx.gasLimit * gasPriceWei
      const canPrepay = sender.balance >= requiredWei
      const executionState = canPrepay ? overlay.fork() : overlay
      if (canPrepay && upfrontWei > 0n) {
        yield* executionState.patchAccount(from, { balance: sender.balance - upfrontWei })
      }
      const raw = yield* engine.execute(
        { from, to, data: tx.data, value: tx.valueWei, gasLimit: tx.gasLimit, gasPrice: gasPriceWei },
        env,
        executionState.reader(ctx.blockHash),
      )
      const execution: ExecutionResult =
        canPrepay && upfrontWei > 0n
          ? {
              ...raw,
              accountChanges: raw.accountChanges.map((c) =>
                c.address === from
                  ? { ...c, balanceBefore: c.balanceBefore + upfrontWei, balanceAfter: c.balanceAfter + upfrontWei }
                  : c,
              ),
            }
          : raw

      const failure =
        execution.status === "revert"
          ? execution.revertReason !== undefined
            ? `execution reverted: ${execution.revertReason}`
            : "execution reverted"
          : execution.status === "halt"
            ? `execution halted: ${execution.haltReason}`
            : !canPrepay
              ? `insufficient funds for gas * price + value: balance ${sender.balance.toString()}, needs ${requiredWei.toString()}`
              : undefined
      const succeeded = failure === undefined

      const assetDeltas: Array<AssetDelta> = []
      if (succeeded) {
        const changed = execution.accountChanges.filter((c) => c.balanceAfter !== c.balanceBefore)
        for (const c of [...changed.filter((x) => x.address === from), ...changed.filter((x) => x.address !== from)]) {
          assetDeltas.push({ asset: `ETH:${c.address}`, deltaWei: c.balanceAfter - c.balanceBefore })
        }
      }

      const stateOverridden = prepared.overridden || ctx.diverged
      const expiresAtMs = Math.min(simulatedAtMs + 60_000, expiresAt)
      const envelope = normalizeTransactionEnvelope(tx, ctx.header.hash, expiresAt)
      const txDigest = yield* Effect.tryPromise({ try: () => computeTxDigest(tx), catch: toNodeError(method) })
      const envelopeDigest = yield* Effect.tryPromise({
        try: () => computeCanonicalEnvelopeDigest(envelope),
        catch: toNodeError(method),
      })

      const unsignedReceipt: SimulationReceiptUnsigned = {
        receiptId: `zevm-sim-${++receiptSeq}-${cache.epoch}`,
        txDigest,
        chainId: tx.chainId,
        forkBlockNumber: ctx.header.number,
        gasUsed: execution.gasUsed,
        succeeded,
        assetDeltas,
        simulatedAtMs,
        expiresAtMs,
        expiresAt,
        verifierTag: "zevm-local-fork" as const,
        executionKind: ctx.executionKind,
        trustTier: trustTierFor(ctx.executionKind, stateOverridden),
        stateOverridden,
        blockHash: ctx.header.hash,
        simulationBlockHash: ctx.header.hash,
        envelopeDigest,
        canonicalEnvelopeDigest: envelopeDigest,
      }
      const attestation = yield* Effect.tryPromise({
        try: () => createSimulationAttestation(unsignedReceipt, config.attestationSecret),
        catch: toNodeError(method),
      })

      return {
        prepared,
        outcome: {
          receipt: { ...unsignedReceipt, attestation },
          execution,
          header: ctx.header,
          executionBlockNumber: env.number,
          gasPriceWei,
          feeWei: execution.gasUsed * gasPriceWei,
          senderBalanceBeforeWei: sender.balance,
          senderNonceBefore: sender.nonce,
          requiredBalanceWei: requiredWei,
          ...(failure !== undefined ? { failure } : {}),
        },
      }
    })

  const simulate: StaxNodeShape["simulate"] = (tx, options) =>
    // Holds the write lock: a write landing mid-simulation would change the state it reads
    // while its receipt still said `stateOverridden: false`.
    Effect.map(runSimulation("simulateTransaction", tx, options), (r) => r.outcome).pipe(serialized)
  const simulateReceipt = (tx: TransactionRequest, nowMs?: number) =>
    Effect.map(simulate(tx, nowMs !== undefined ? { nowMs } : undefined), (o) => o.receipt)

  return {
    chainId,
    mode: config.mode,
    forkBlockNumber,
    epoch: () => Effect.sync(() => cache.epoch),
    head: () => Effect.map(context("head"), (ctx) => ctx.header),
    blockHash: () => Effect.map(context("blockHash"), (ctx) => ctx.header.hash),
    route: (request) => Effect.sync(() => route(request)),
    advanceEpoch: () =>
      Effect.sync(() => {
        mine(0n)
        return cache.epoch
      }).pipe(serialized),
    resetFork: () =>
      Effect.sync(() => {
        cache.resetFork()
        if (isLocal) {
          localOverlay.clear()
          localHead = sealLocal(genesisHeader.hash, 0n)
        } else if (pinned !== undefined) {
          pinned.overlay.clear()
        }
        return cache.epoch
      }).pipe(serialized),

    getAccount: (rawAddr) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("getAccount", rawAddr)
        const ctx = yield* context("getAccount")
        const target = route({ kind: "mutable_account", address: addr })
        const account = yield* ctx.overlay.account(addr)
        if (account.nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
          return yield* fail("getAccount", `Nonce of ${addr} exceeds the safe integer range`)
        }
        cache.setMutable(`acct:${addr}`, `${account.balance.toString()}:${account.nonce.toString()}`)
        return {
          address: addr,
          balanceWei: account.balance,
          nonce: Number(account.nonce),
          bytecode: account.code,
          epoch: cache.epoch,
          target,
        }
      }),

    getBytecode: (rawAddr) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("getBytecode", rawAddr)
        const ctx = yield* context("getBytecode")
        const target = route({ kind: "immutable_bytecode", address: addr })
        if (ctx.overlay.hasLocalAccount(addr)) {
          return { bytecode: (yield* ctx.overlay.account(addr)).code, target }
        }
        // Code at a block hash never changes, so it lives in the immutable cache under that hash.
        const baseHash = isLocal ? genesisHeader.hash : ctx.header.hash
        const key = immutableCodeKey(baseHash, addr)
        const cached = cache.getImmutable(key)
        if (cached !== undefined) return { bytecode: cached, target }
        const code = (yield* ctx.overlay.base.account(addr)).code
        if (code.length > 2) cache.setImmutable(key, code)
        return { bytecode: code, target }
      }),

    getStorageAt: (rawAddr, rawSlot) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("getStorageAt", rawAddr)
        const slot = yield* parseWord("getStorageAt", "storage slot", rawSlot)
        const ctx = yield* context("getStorageAt")
        return wordHex(yield* ctx.overlay.storageAt(addr, slot))
      }),

    deployBytecode: (rawAddr, bytecode) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("deployBytecode", rawAddr)
        if (!HEX_BYTES_RE.test(bytecode)) {
          return yield* fail("deployBytecode", `Invalid hex bytecode: ${bytecode}`)
        }
        const ctx = yield* context("deployBytecode")
        yield* ctx.overlay.patchAccount(addr, { code: bytecode })
        mine(0n)
      }).pipe(serialized),

    setBalance: (rawAddr, balanceWei) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("setBalance", rawAddr)
        if (balanceWei < 0n || balanceWei > UINT256_MAX) {
          return yield* fail("setBalance", "Balance must be a non-negative uint256")
        }
        const ctx = yield* context("setBalance")
        yield* ctx.overlay.patchAccount(addr, { balance: balanceWei })
        mine(0n)
      }).pipe(serialized),

    setStorageAt: (rawAddr, rawSlot, rawValue) =>
      Effect.gen(function* () {
        const addr = yield* normalizeAddress("setStorageAt", rawAddr)
        const slot = yield* parseWord("setStorageAt", "storage slot", rawSlot)
        const value = yield* parseWord("setStorageAt", "storage value", rawValue)
        const ctx = yield* context("setStorageAt")
        ctx.overlay.setStorage(addr, slot, value)
        mine(0n)
      }).pipe(serialized),

    call: (request) =>
      Effect.gen(function* () {
        const from = yield* normalizeAddress("call", request.from ?? CALL_DEFAULT_FROM)
        const to = yield* normalizeAddress("call", request.to)
        if (!HEX_BYTES_RE.test(request.data)) return yield* fail("call", `Invalid hex calldata: ${request.data}`)
        const value = request.valueWei ?? 0n
        if (value < 0n || value > UINT256_MAX) return yield* fail("call", "Call value must be a uint256")
        const ctx = yield* context("call")
        return yield* engine.execute(
          { from, to, data: request.data, value, gasLimit: request.gasLimit ?? ctx.env.gasLimit, gasPrice: 0n },
          ctx.env,
          ctx.overlay.reader(ctx.blockHash),
        )
      }),

    simulate,
    simulateBeforeSign: simulateReceipt,
    simulateTransaction: simulateReceipt,

    executeTransaction: (tx, nowMs) =>
      Effect.gen(function* () {
        const { outcome, prepared } = yield* runSimulation(
          "executeTransaction",
          tx,
          nowMs !== undefined ? { nowMs } : undefined,
        )
        const { overlay, from, env } = prepared
        const { execution, feeWei } = outcome
        if (outcome.senderBalanceBeforeWei < outcome.requiredBalanceWei) {
          return yield* fail(
            "executeTransaction",
            outcome.failure ?? "insufficient funds for gas * price + value",
          )
        }
        yield* overlay.applyExecution(execution.accountChanges, execution.storageChanges)
        const sender = yield* overlay.account(from)
        yield* overlay.patchAccount(from, { balance: sender.balance - feeWei, nonce: sender.nonce + 1n })
        const tipWei = execution.gasUsed * (outcome.gasPriceWei - env.baseFee)
        if (tipWei > 0n) {
          const coinbase = yield* overlay.account(env.coinbase)
          yield* overlay.patchAccount(env.coinbase, { balance: coinbase.balance + tipWei })
        }
        mine(execution.gasUsed)
        return outcome
      }).pipe(serialized),
  }
}

/** The read-routing part of a node: what `node/read` callers need, with no execution. */
export type NodeReadRouter = Pick<StaxNodeShape, "chainId" | "mode" | "route" | "epoch">

/**
 * A read router with empty caches. It answers where a read would be served from, using the
 * same pure `routeNodeRead` as `StaxNode`, and executes nothing.
 *
 * @throws {Error} on an invalid chain id or fork block.
 */
export function makeNodeReadRouter(config: {
  readonly mode: NodeMode
  readonly chainId?: number
  readonly forkBlockNumber?: bigint
}): NodeReadRouter {
  const chainId = config.chainId ?? 8453
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`Invalid chainId: ${String(chainId)}`)
  }
  const forkBlockNumber = config.forkBlockNumber ?? 25_000_000n
  if (forkBlockNumber < 0n) {
    throw new Error(`Invalid forkBlockNumber: ${forkBlockNumber.toString()}`)
  }
  return {
    chainId,
    mode: config.mode,
    epoch: () => Effect.succeed(0),
    route: (request) =>
      Effect.sync(() =>
        routeNodeRead(request, {
          mode: config.mode,
          forkBlockNumber,
          epoch: 0,
          inImmutableCache: false,
          inEpochCache: false,
        }),
      ),
  }
}

/** `StaxNode` on whichever `ExecutionEngine` the application provides. */
export const StaxNodeLayer = (config: StaxNodeConfig): Layer.Layer<StaxNode, never, ExecutionEngine> =>
  Layer.effect(
    StaxNode,
    Effect.gen(function* () {
      return makeStaxNode(config, yield* ExecutionEngine)
    }),
  )
