import { Effect } from "effect"
import type { EthAddress, HexString } from "@stax/core"
import {
  DEV_CHAIN_STORAGE_LAYOUTS,
  DEV_POOL_RESERVE_USDC_SLOT,
  DEV_POOL_RESERVE_WETH_SLOT,
  StaxNode,
  buildFullSimulationTrace,
  decodeCalldataAuto,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  padUint256Hex,
  type FullSimulationTrace,
  type SimulationOutcome,
  type SimulationOverrides,
  type SimulationStateOverrides,
  type StaxNodeShape,
} from "@stax/node"
import {
  BASE_ETH_USDC_POOL,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  WalletService,
  type SignedTransactionResult,
  type SimulationReceipt,
  type TransactionRequest,
} from "@stax/services"
import type { HostServices } from "./layers.ts"
import {
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  WEI_PER_ETH,
  formatMicroToUsdc,
  formatPreviewEth,
  formatWeiToEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
  type PracticePoolState,
} from "./practice-math.ts"

export {
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  formatMicroToUsdc,
  formatWeiToEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
  type PracticePoolState,
}

export interface RealSwapPreview {
  readonly tx: TransactionRequest
  readonly receipt: SimulationReceipt
  readonly trace: FullSimulationTrace
  readonly amountInWei: bigint
  readonly expectedOutUsdcMicro: bigint
  readonly ethDisplay: string
  readonly usdcDisplay: string
  readonly gasUsedDisplay: string
  readonly blockNumberDisplay: string
  readonly simulatedAtTime: string
}

export interface RealSwapExecution {
  readonly signed: SignedTransactionResult
  readonly actualOutUsdcMicro: bigint
  readonly matchedPreview: boolean
  readonly nextEthWei: bigint
  readonly nextPool: PracticePoolState
  /** Gas fee the committed transaction paid, in wei. */
  readonly feeWei: bigint
  readonly ethDisplay: string
  readonly usdcDisplay: string
  readonly blockNumber: bigint
}

export interface LocalTestnetMutationResult {
  readonly nextEthWei: bigint
  readonly blockNumber: bigint
  readonly epoch: number
}

function encodeSwapCalldata(
  recipient: EthAddress,
  amountInWei: bigint,
  minOutMicro: bigint,
): HexString {
  return encodeUniswapV3ExactInputSingle({
    tokenIn: BASE_WETH_ADDRESS,
    tokenOut: BASE_USDC_ADDRESS,
    fee: 500,
    recipient,
    amountIn: amountInWei,
    amountOutMinimum: minOutMicro,
    sqrtPriceLimitX96: 0n,
  })
}

function encodeTipCalldata(recipient: EthAddress, amountInWei: bigint): HexString {
  return encodeCalldataAuto("function tip(address recipient, uint256 minTipWei) payable", [
    recipient,
    amountInWei,
  ]).calldata
}

// The lazy runtime can initialize locale data once for every preview.
const blockAndGasFormatter = new Intl.NumberFormat("en-US")

function formatWallClock(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const ss = String(d.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

type PracticeError = { readonly message: string }

function nodeError<A, R>(effect: Effect.Effect<A, { readonly reason: string }, R>): Effect.Effect<A, PracticeError, R> {
  return effect.pipe(Effect.mapError((e) => ({ message: e.reason })))
}

/** Read the local router's output without creating a receipt or committing a transaction. */
export function readPracticeQuote(amountWei: bigint): Effect.Effect<bigint, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    if (node.mode !== "trusted_local" || amountWei <= 0n) {
      return yield* Effect.fail({ message: "A practice quote requires a positive amount on the local testnet." })
    }
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const result = yield* nodeError(
      node.call({
        from: account,
        to: PRACTICE_SWAP_CONTRACT,
        valueWei: amountWei,
        gasLimit: 185_000n,
        // This eth_call asks for a quote. Preview calculates the actual slippage floor.
        data: encodeSwapCalldata(account, amountWei, 0n),
      }),
    )
    if (result.status !== "success" || result.output.length !== 66) {
      return yield* Effect.fail({ message: "Could not quote the local swap." })
    }
    return BigInt(result.output)
  })
}

/** Reads the pool reserves, the account's USDC balance, and its nonce from real chain state. */
export function readPracticePool(): Effect.Effect<PracticePoolState, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    return yield* readPoolState(node, account)
  })
}

function readPoolReserves(node: StaxNodeShape) {
  return Effect.gen(function* () {
    const reserveWeth = yield* nodeError(
      node.getStorageAt(BASE_ETH_USDC_POOL, padUint256Hex(DEV_POOL_RESERVE_WETH_SLOT)),
    )
    const reserveUsdc = yield* nodeError(
      node.getStorageAt(BASE_ETH_USDC_POOL, padUint256Hex(DEV_POOL_RESERVE_USDC_SLOT)),
    )
    return { ethReserveWei: BigInt(reserveWeth), usdcReserveMicro: BigInt(reserveUsdc) }
  })
}

function readPoolState(node: StaxNodeShape, account: EthAddress): Effect.Effect<PracticePoolState, PracticeError> {
  return Effect.gen(function* () {
    const reserves = yield* readPoolReserves(node)
    const balanceCall = yield* nodeError(
      node.call({
        to: BASE_USDC_ADDRESS,
        data: encodeCalldataAuto("balanceOf(address account)", [account]).calldata,
      }),
    )
    if (balanceCall.status !== "success" || balanceCall.output.length !== 66) {
      return yield* Effect.fail({ message: "USDC balanceOf call failed on the local chain." })
    }
    const snapshot = yield* nodeError(node.getAccount(account))
    return {
      ...reserves,
      userUsdcMicro: BigInt(balanceCall.output),
      nonce: snapshot.nonce,
    }
  })
}

/** Turns Studio what-if inputs into the state overrides the node applies to one simulation. */
function stateOverrides(
  account: EthAddress,
  target: EthAddress,
  input: { readonly fromBalanceWei?: bigint; readonly blockNumber?: bigint; readonly customBytecode?: HexString },
): SimulationStateOverrides | undefined {
  const hasCode = input.customBytecode !== undefined && input.customBytecode.length > 2
  if (input.fromBalanceWei === undefined && input.blockNumber === undefined && !hasCode) return undefined
  return {
    ...(input.fromBalanceWei !== undefined ? { balances: { [account]: input.fromBalanceWei } } : {}),
    ...(hasCode ? { code: { [target]: input.customBytecode! } } : {}),
    ...(input.blockNumber !== undefined ? { blockNumber: input.blockNumber } : {}),
  }
}

/**
 * Executes `tx` in the node's EVM and builds its Studio trace. After an out-of-gas halt it
 * executes the transaction once more with the block gas limit, so the suggested limit is
 * the gas the EVM really used.
 */
function simulateWithTrace(
  node: StaxNodeShape,
  tx: TransactionRequest,
  options: {
    readonly nowMs: number
    readonly runNumber: number
    readonly overrides: SimulationStateOverrides | undefined
    readonly customBytecode?: HexString
    readonly signatureHint?: string
  },
): Effect.Effect<{ readonly outcome: SimulationOutcome; readonly trace: FullSimulationTrace }, PracticeError> {
  return Effect.gen(function* () {
    const simOptions = {
      nowMs: options.nowMs,
      ...(options.overrides !== undefined ? { overrides: options.overrides } : {}),
    }
    const outcome = yield* nodeError(node.simulate(tx, simOptions))
    let gasUsedWithBlockLimit: bigint | undefined = undefined
    if (outcome.execution.status === "halt" && outcome.execution.haltReason === "outOfGas") {
      const unlimited = yield* nodeError(
        node.simulate({ ...tx, gasLimit: outcome.header.gasLimit }, simOptions),
      )
      if (unlimited.execution.status === "success") gasUsedWithBlockLimit = unlimited.execution.gasUsed
    }
    const targetBytecode =
      options.customBytecode !== undefined && options.customBytecode.length > 2
        ? options.customBytecode
        : (yield* nodeError(node.getBytecode(tx.to))).bytecode
    const trace = yield* Effect.try({
      try: () =>
        buildFullSimulationTrace({
          tx,
          outcome,
          runNumber: options.runNumber,
          targetBytecode,
          storageLayouts: DEV_CHAIN_STORAGE_LAYOUTS,
          ...(options.signatureHint ? { signatureHint: options.signatureHint } : {}),
          ...(gasUsedWithBlockLimit !== undefined ? { gasUsedWithBlockLimit } : {}),
        }),
      catch: (err) => ({ message: err instanceof Error ? err.message : String(err) }),
    })
    return { outcome, trace }
  })
}

/**
 * Previews a practice swap or tip by executing it in the node's EVM against current chain
 * state. The quote that sets `amountOutMinimum` uses the pool's real reserves, and
 * `expectedOutUsdcMicro` is the amount the router really returned.
 */
export function runPracticeSwapPreview(
  amountInWei: bigint,
  targetContract: EthAddress = PRACTICE_SWAP_CONTRACT,
  options?: {
    readonly slippageBps?: number
    readonly runNumber?: number
    readonly overrides?: SimulationOverrides
  },
): Effect.Effect<RealSwapPreview, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const snapshot = yield* nodeError(node.getAccount(account))
    const effectiveBalance = options?.overrides?.fromBalanceWei ?? snapshot.balanceWei
    const effectiveValue = options?.overrides?.valueWei ?? amountInWei
    if (effectiveValue > effectiveBalance && !options?.overrides) {
      return yield* Effect.fail({
        message: `You have ${formatWeiToEth(snapshot.balanceWei)} ETH on your local testnet. Run /faucet or open Local testnet to mint +1 test ETH.`,
      })
    }

    const isSwap = targetContract.toLowerCase() === PRACTICE_SWAP_CONTRACT.toLowerCase()
    const quotedOutUsdcMicro = isSwap
      ? quoteEthForUsdcMicro(effectiveValue, yield* readPoolReserves(node))
      : 0n
    const slippageBps = BigInt(options?.slippageBps ?? 50)
    const minOutMicro = (quotedOutUsdcMicro * (10_000n - slippageBps)) / 10_000n
    const now = Date.now()
    const calldata =
      options?.overrides?.calldata ??
      (isSwap
        ? encodeSwapCalldata(account, effectiveValue, minOutMicro)
        : encodeTipCalldata(targetContract, effectiveValue))

    const tx: TransactionRequest = {
      chainId: node.chainId,
      from: account,
      to: targetContract,
      data: calldata,
      valueWei: effectiveValue,
      nonce: snapshot.nonce,
      gasLimit: options?.overrides?.gasLimit ?? 185_000n,
      expiresAt: now + 60_000,
    }

    const { outcome, trace } = yield* simulateWithTrace(node, tx, {
      nowMs: now,
      runNumber: options?.runNumber ?? 1,
      overrides: stateOverrides(account, targetContract, {
        ...(options?.overrides?.fromBalanceWei !== undefined
          ? { fromBalanceWei: options.overrides.fromBalanceWei }
          : {}),
        ...(options?.overrides?.blockNumber !== undefined ? { blockNumber: options.overrides.blockNumber } : {}),
        ...(options?.overrides?.customBytecode !== undefined
          ? { customBytecode: options.overrides.customBytecode }
          : {}),
      }),
      ...(options?.overrides?.customBytecode !== undefined
        ? { customBytecode: options.overrides.customBytecode }
        : {}),
      ...(options?.overrides?.signatureHint ? { signatureHint: options.overrides.signatureHint } : {}),
    })
    const { receipt } = outcome

    if (!receipt.succeeded && !options?.overrides) {
      return yield* Effect.fail({
        message: "This transaction would revert on the local fork.",
      })
    }

    // The router returns `amountOut` as one ABI word. Use what the EVM returned.
    const expectedOutUsdcMicro =
      isSwap && receipt.succeeded && outcome.execution.output.length === 66
        ? BigInt(outcome.execution.output)
        : 0n

    return {
      tx,
      receipt,
      trace,
      amountInWei: effectiveValue,
      expectedOutUsdcMicro,
      ethDisplay: formatPreviewEth(effectiveValue),
      usdcDisplay: formatMicroToUsdc(expectedOutUsdcMicro),
      gasUsedDisplay: blockAndGasFormatter.format(receipt.gasUsed),
      blockNumberDisplay: blockAndGasFormatter.format(outcome.executionBlockNumber),
      simulatedAtTime: formatWallClock(receipt.simulatedAtMs),
    }
  })
}

/**
 * Simulates ANY transaction (custom target contract, calldata, value, gas limit, or state
 * overrides) in the node's EVM and returns the full storage, token, log, and call trace.
 */
export function runArbitraryTxSimulation(input: {
  readonly to: EthAddress
  readonly calldata: HexString
  readonly valueWei: bigint
  readonly gasLimit?: bigint
  readonly runNumber?: number
  readonly signatureHint?: string
  readonly customBytecode?: HexString
  readonly fromBalanceWeiOverride?: bigint
  readonly blockNumberOverride?: bigint
}): Effect.Effect<
  { readonly tx: TransactionRequest; readonly receipt: SimulationReceipt; readonly trace: FullSimulationTrace },
  PracticeError,
  HostServices
> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const snapshot = yield* nodeError(node.getAccount(account))
    const now = Date.now()
    let effectiveCalldata: HexString = input.calldata || "0x"
    // Keep Uniswap V3 exactInputSingle calldata synchronized when Value (ETH) or `5x size` override changes amountIn
    if (effectiveCalldata.toLowerCase().startsWith("0x04e45aaf") && input.valueWei > 0n) {
      const dec = decodeCalldataAuto(effectiveCalldata)
      const byName = (k: string) => dec.params.find((p) => p.name.endsWith(k))?.value
      const curAmt = byName("amountIn")
      if (curAmt && BigInt(curAmt) !== input.valueWei) {
        const pool = yield* readPoolReserves(node)
        const quotedOut = quoteEthForUsdcMicro(input.valueWei, pool)
        const minOut = (quotedOut * 9950n) / 10_000n
        effectiveCalldata = encodeUniswapV3ExactInputSingle({
          tokenIn: (byName("tokenIn") || BASE_WETH_ADDRESS) as EthAddress,
          tokenOut: (byName("tokenOut") || BASE_USDC_ADDRESS) as EthAddress,
          fee: Number(byName("fee") ?? 500),
          recipient: (byName("recipient") || account) as EthAddress,
          amountIn: input.valueWei,
          amountOutMinimum: minOut,
          sqrtPriceLimitX96: BigInt(byName("sqrtPriceLimitX96") ?? 0),
        })
      }
    }
    const tx: TransactionRequest = {
      chainId: node.chainId,
      from: account,
      to: input.to,
      data: effectiveCalldata,
      valueWei: input.valueWei,
      nonce: snapshot.nonce,
      gasLimit: input.gasLimit ?? 250_000n,
      expiresAt: now + 60_000,
    }
    const { outcome, trace } = yield* simulateWithTrace(node, tx, {
      nowMs: now,
      runNumber: input.runNumber ?? 1,
      overrides: stateOverrides(account, input.to, {
        ...(input.fromBalanceWeiOverride !== undefined ? { fromBalanceWei: input.fromBalanceWeiOverride } : {}),
        ...(input.blockNumberOverride !== undefined ? { blockNumber: input.blockNumberOverride } : {}),
        ...(input.customBytecode !== undefined ? { customBytecode: input.customBytecode } : {}),
      }),
      ...(input.customBytecode !== undefined ? { customBytecode: input.customBytecode } : {}),
      ...(input.signatureHint ? { signatureHint: input.signatureHint } : {}),
    })
    return { tx, receipt: outcome.receipt, trace }
  })
}

/**
 * Signs the previewed transaction through `WalletService.signTransaction` (HMAC attestation,
 * 12-field canonical envelope digest, real-execution receipt, `trigger: "user"`), then
 * executes it on `StaxNode`, which commits the EVM state changes and mines a block.
 * `matchedPreview` is true when the committed execution returned what the preview returned.
 */
export function executePracticeSwap(
  preview: RealSwapPreview,
  trigger: "user" | "agent",
): Effect.Effect<RealSwapExecution, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const signed = yield* wallet
      .signTransaction({
        tx: preview.tx,
        simulation: preview.receipt,
        trigger,
      })
      .pipe(
        Effect.mapError((err) => ({
          message:
            err._tag === "PersonOnlyViolationError"
              ? "Only you can approve transactions."
              : err.reason,
        })),
      )

    const account = yield* wallet.getAccount()
    const committed = yield* nodeError(node.executeTransaction(preview.tx))
    if (!committed.receipt.succeeded) {
      return yield* Effect.fail({
        message: `The transaction failed when it executed: ${committed.failure ?? "execution failed"}.`,
      })
    }
    const after = yield* nodeError(node.getAccount(account))
    const head = yield* nodeError(node.head())

    const isSwap = preview.tx.to.toLowerCase() === PRACTICE_SWAP_CONTRACT.toLowerCase()
    const actualOutUsdcMicro =
      isSwap && committed.execution.output.length === 66 ? BigInt(committed.execution.output) : 0n

    return {
      signed,
      actualOutUsdcMicro,
      matchedPreview: actualOutUsdcMicro === preview.expectedOutUsdcMicro,
      nextEthWei: after.balanceWei,
      nextPool: yield* readPoolState(node, account),
      feeWei: committed.feeWei,
      ethDisplay: formatPreviewEth(preview.amountInWei),
      usdcDisplay: formatMicroToUsdc(actualOutUsdcMicro),
      blockNumber: head.number,
    }
  })
}

/** Mints test ETH onto the practice account on the local chain, which mines a block. */
export function mintLocalTestnetEth(
  amountWei: bigint = WEI_PER_ETH,
): Effect.Effect<LocalTestnetMutationResult, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const before = yield* nodeError(node.getAccount(account))
    const nextEthWei = before.balanceWei + amountWei
    yield* nodeError(node.setBalance(account, nextEthWei))
    const head = yield* nodeError(node.head())
    return { nextEthWei, blockNumber: head.number, epoch: yield* node.epoch() }
  })
}

/** Resets the local chain to its genesis state. */
export function resetLocalTestnet(): Effect.Effect<LocalTestnetMutationResult, PracticeError, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const epoch = yield* nodeError(node.resetFork())
    const fresh = yield* nodeError(node.getAccount(account))
    const head = yield* nodeError(node.head())
    return { nextEthWei: fresh.balanceWei, blockNumber: head.number, epoch }
  })
}
