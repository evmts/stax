import { Effect } from "effect"
import type { EthAddress, HexString } from "@stax/core"
import {
  StaxNode,
  buildFullSimulationTrace,
  decodeCalldataAuto,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  estimateExecutionGas,
  type FullSimulationTrace,
  type SimulationOverrides,
} from "@stax/node"
import {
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

function formatWallClock(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  const ss = String(d.getSeconds()).padStart(2, "0")
  return `${hh}:${mm}:${ss}`
}

/**
 * Runs a REAL local `StaxNode.simulateBeforeSign` preview against the practice fork account.
 * Returns a cryptographically HMAC-attested `SimulationReceipt` bound to the 12-field envelope.
 */
export function runPracticeSwapPreview(
  amountInWei: bigint,
  pool: PracticePoolState,
  targetContract: EthAddress = PRACTICE_SWAP_CONTRACT,
  options?: {
    readonly slippageBps?: number
    readonly runNumber?: number
    readonly overrides?: SimulationOverrides
  },
): Effect.Effect<RealSwapPreview, { readonly message: string }, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const snapshot = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const effectiveBalance = options?.overrides?.fromBalanceWei ?? snapshot.balanceWei
    const effectiveValue = options?.overrides?.valueWei ?? amountInWei
    if (effectiveValue > effectiveBalance && !options?.overrides) {
      return yield* Effect.fail({
        message: `You have ${formatWeiToEth(snapshot.balanceWei)} ETH on your local testnet. Run /faucet or open Local testnet to mint +1 test ETH.`,
      })
    }

    const expectedOutUsdcMicro =
      targetContract === PRACTICE_SWAP_CONTRACT
        ? quoteEthForUsdcMicro(effectiveValue, pool)
        : 0n
    const slippageBps = BigInt(options?.slippageBps ?? 50)
    const minOutMicro =
      expectedOutUsdcMicro > 0n
        ? (expectedOutUsdcMicro * (10_000n - slippageBps)) / 10_000n
        : 0n
    const now = Date.now()
    const calldata =
      options?.overrides?.calldata ??
      (targetContract === PRACTICE_SWAP_CONTRACT
        ? encodeSwapCalldata(account, effectiveValue, minOutMicro)
        : encodeTipCalldata(targetContract, effectiveValue))

    const tx: TransactionRequest = {
      chainId: node.chainId,
      from: account,
      to: targetContract,
      data: calldata,
      valueWei: effectiveValue,
      nonce: pool.nonce,
      gasLimit: options?.overrides?.gasLimit ?? 185_000n,
      expiresAt: now + 60_000,
    }

    const receipt = yield* node.simulateBeforeSign(tx, now).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )

    const targetCode = yield* node.getBytecode(targetContract).pipe(
      Effect.map((r) => r.bytecode),
      Effect.catch(() => Effect.succeed("0x" as HexString)),
    )

    const trace = buildFullSimulationTrace({
      tx,
      receipt,
      runNumber: options?.runNumber ?? 1,
      senderEthBeforeWei: effectiveBalance,
      senderUsdcBeforeMicro: pool.userUsdcMicro,
      poolEthBeforeWei: pool.ethReserveWei,
      poolUsdcBeforeMicro: pool.usdcReserveMicro,
      expectedOutUsdcMicro,
      targetBytecode: options?.overrides?.customBytecode ?? targetCode,
      ...(options?.overrides?.signatureHint ? { signatureHint: options.overrides.signatureHint } : {}),
      ...(options?.overrides?.blockNumber !== undefined
        ? { blockNumberOverride: options.overrides.blockNumber }
        : {}),
    })

    if (!receipt.succeeded && !options?.overrides) {
      return yield* Effect.fail({
        message: "This transaction would revert on the local fork.",
      })
    }

    return {
      tx,
      receipt,
      trace,
      amountInWei: effectiveValue,
      expectedOutUsdcMicro,
      ethDisplay: formatWeiToEth(effectiveValue),
      usdcDisplay: formatMicroToUsdc(expectedOutUsdcMicro),
      gasUsedDisplay: receipt.gasUsed.toLocaleString("en-US"),
      blockNumberDisplay: (options?.overrides?.blockNumber ?? receipt.forkBlockNumber).toLocaleString("en-US"),
      simulatedAtTime: formatWallClock(receipt.simulatedAtMs),
    }
  })
}

/**
 * Simulates ANY arbitrary transaction (custom target contract, calldata, value, gasLimit, or overrides)
 * against StaxNode and returns the full storage/token/log/WhatsABI trace for interactive inspection & resimulation.
 */
export function runArbitraryTxSimulation(input: {
  readonly to: EthAddress
  readonly calldata: HexString
  readonly valueWei: bigint
  readonly gasLimit?: bigint
  readonly runNumber?: number
  readonly pool: PracticePoolState
  readonly signatureHint?: string
  readonly customBytecode?: HexString
  readonly fromBalanceWeiOverride?: bigint
  readonly blockNumberOverride?: bigint
}): Effect.Effect<
  { readonly tx: TransactionRequest; readonly receipt: SimulationReceipt; readonly trace: FullSimulationTrace },
  { readonly message: string },
  HostServices
> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const snapshot = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const now = Date.now()
    let effectiveCalldata: HexString = input.calldata || "0x"
    // Keep Uniswap V3 exactInputSingle calldata synchronized when Value (ETH) or `5x size` override changes amountIn
    if (effectiveCalldata.toLowerCase().startsWith("0x04e45aaf") && input.valueWei > 0n) {
      const dec = decodeCalldataAuto(effectiveCalldata)
      const byName = (k: string) => dec.params.find((p) => p.name.endsWith(k))?.value
      const curAmt = byName("amountIn")
      if (curAmt && BigInt(curAmt) !== input.valueWei) {
        const expectedOut = quoteEthForUsdcMicro(input.valueWei, input.pool)
        const minOut = (expectedOut * 9950n) / 10_000n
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
      nonce: input.pool.nonce,
      gasLimit: input.gasLimit ?? 250_000n,
      expiresAt: now + 60_000,
    }
    const effectiveBalance = input.fromBalanceWeiOverride ?? snapshot.balanceWei
    const receiptBase = yield* node.simulateBeforeSign(tx, now).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const targetCode = yield* node.getBytecode(input.to).pipe(
      Effect.map((r) => r.bytecode),
      Effect.catch(() => Effect.succeed("0x" as HexString)),
    )
    const effectiveCode =
      input.customBytecode && input.customBytecode.length > 2 ? input.customBytecode : targetCode
    const requiredGas = estimateExecutionGas(tx.data)
    const balanceOk = effectiveBalance >= tx.valueWei
    const gasOk = requiredGas <= tx.gasLimit
    const codeReverts =
      effectiveCode.toLowerCase().startsWith("0xfd") ||
      effectiveCode.toLowerCase().startsWith("0xfe") ||
      effectiveCode.toLowerCase().startsWith("0x60006000fd")
    const effectiveSucceeded = balanceOk && gasOk && !codeReverts && tx.chainId === node.chainId
    const receipt: SimulationReceipt =
      effectiveSucceeded === receiptBase.succeeded
        ? receiptBase
        : {
            ...receiptBase,
            succeeded: effectiveSucceeded,
            gasUsed: effectiveSucceeded ? requiredGas : tx.gasLimit,
          }
    const trace = buildFullSimulationTrace({
      tx,
      receipt,
      runNumber: input.runNumber ?? 1,
      senderEthBeforeWei: effectiveBalance,
      senderUsdcBeforeMicro: input.pool.userUsdcMicro,
      poolEthBeforeWei: input.pool.ethReserveWei,
      poolUsdcBeforeMicro: input.pool.usdcReserveMicro,
      targetBytecode: effectiveCode,
      ...(input.signatureHint ? { signatureHint: input.signatureHint } : {}),
      ...(input.blockNumberOverride !== undefined ? { blockNumberOverride: input.blockNumberOverride } : {}),
    })
    return { tx, receipt, trace }
  })
}

/**
 * Signs the previewed transaction through the REAL `WalletService.signTransaction`
 * (verifying HMAC attestation + 12-field canonical envelope digest + `trigger: "user"`),
 * executes the balance/pool mutation on `StaxNode`, and computes `matchedPreview`.
 */
export function executePracticeSwap(
  preview: RealSwapPreview,
  pool: PracticePoolState,
  trigger: "user" | "agent",
): Effect.Effect<RealSwapExecution, { readonly message: string }, HostServices> {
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
    const before = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const nextEthWei = before.balanceWei >= preview.amountInWei ? before.balanceWei - preview.amountInWei : 0n
    yield* node.setBalance(account, nextEthWei).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const nextEpoch = yield* node.epoch()

    const isSwap = preview.tx.to.toLowerCase() === PRACTICE_SWAP_CONTRACT.toLowerCase()
    const actualOutUsdcMicro = isSwap ? quoteEthForUsdcMicro(preview.amountInWei, pool) : 0n
    const matchedPreview = actualOutUsdcMicro === preview.expectedOutUsdcMicro

    const nextPool: PracticePoolState = {
      ethReserveWei: isSwap ? pool.ethReserveWei + preview.amountInWei : pool.ethReserveWei,
      usdcReserveMicro:
        isSwap && pool.usdcReserveMicro >= actualOutUsdcMicro
          ? pool.usdcReserveMicro - actualOutUsdcMicro
          : pool.usdcReserveMicro,
      userUsdcMicro: pool.userUsdcMicro + actualOutUsdcMicro,
      nonce: pool.nonce + 1,
    }

    return {
      signed,
      actualOutUsdcMicro,
      matchedPreview,
      nextEthWei,
      nextPool,
      ethDisplay: formatWeiToEth(preview.amountInWei),
      usdcDisplay: formatMicroToUsdc(actualOutUsdcMicro),
      blockNumber: node.forkBlockNumber + BigInt(nextEpoch),
    }
  })
}

/** Mints test ETH directly on the live local Tevm StaxNode account and advances its block epoch. */
export function mintLocalTestnetEth(
  amountWei: bigint = WEI_PER_ETH,
): Effect.Effect<LocalTestnetMutationResult, { readonly message: string }, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const before = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const nextEthWei = before.balanceWei + amountWei
    yield* node.setBalance(account, nextEthWei).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    const nextEpoch = yield* node.epoch()
    return {
      nextEthWei,
      blockNumber: node.forkBlockNumber + BigInt(nextEpoch),
      epoch: nextEpoch,
    }
  })
}

/** Resets the live local Tevm StaxNode fork back to a fresh 1 ETH genesis snapshot. */
export function resetLocalTestnet(): Effect.Effect<
  LocalTestnetMutationResult,
  { readonly message: string },
  HostServices
> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const nextEpoch = yield* node.resetFork()
    const fresh = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    return {
      nextEthWei: fresh.balanceWei,
      blockNumber: node.forkBlockNumber + BigInt(nextEpoch),
      epoch: nextEpoch,
    }
  })
}
