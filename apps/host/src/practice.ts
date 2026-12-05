import { Effect } from "effect"
import type { EthAddress, HexString } from "@stax/core"
import { StaxNode } from "@stax/node"
import {
  WalletService,
  type SignedTransactionResult,
  type SimulationReceipt,
  type TransactionRequest,
} from "@stax/services"
import type { HostServices } from "./layers.ts"

const WEI_PER_ETH = 1_000_000_000_000_000_000n
const MICRO_PER_USDC = 1_000_000n

/**
 * First-party practice pool state (integer base units only, zero floats).
 * Initialized with 50 ETH / 142,500 USDC (~2,850 USDC/ETH) on the local Base fork.
 */
export interface PracticePoolState {
  readonly ethReserveWei: bigint
  readonly usdcReserveMicro: bigint
  readonly userUsdcMicro: bigint
  readonly nonce: number
}

export const INITIAL_PRACTICE_POOL: PracticePoolState = {
  ethReserveWei: 50n * WEI_PER_ETH,
  usdcReserveMicro: 142_500n * MICRO_PER_USDC,
  userUsdcMicro: 0n,
  nonce: 0,
}

export const PRACTICE_SWAP_CONTRACT: EthAddress = "0x2626664c2603336E57B271c5C0b26F421741e481"
export const PRACTICE_TIP_CONTRACT: EthAddress = "0x3333333333333333333333333333333333333333"
export const PRACTICE_ACCOUNT: EthAddress = "0x1111111111111111111111111111111111111111"

/** Parse a user decimal ETH string cleanly into integer wei without IEEE-754 float math. */
export function parseEthToWei(raw: string): bigint | null {
  const trimmed = raw.trim()
  if (!/^\d+(\.\d{0,18})?$/.test(trimmed)) return null
  const [wholeStr, fracStr = ""] = trimmed.split(".")
  const whole = BigInt(wholeStr || "0")
  const fracPadded = fracStr.padEnd(18, "0")
  const wei = whole * WEI_PER_ETH + BigInt(fracPadded)
  return wei > 0n ? wei : null
}

export function formatWeiToEth(wei: bigint, decimals = 4): string {
  const negative = wei < 0n
  const abs = negative ? -wei : wei
  const whole = abs / WEI_PER_ETH
  const rem = abs % WEI_PER_ETH
  const fracFull = rem.toString().padStart(18, "0")
  const sliced = fracFull.slice(0, decimals).replace(/0+$/, "")
  const body = sliced.length > 0 ? `${whole.toString()}.${sliced}` : whole.toString()
  return negative ? `-${body}` : body
}

export function formatMicroToUsdc(micro: bigint): string {
  const negative = micro < 0n
  const abs = negative ? -micro : micro
  const whole = abs / MICRO_PER_USDC
  const cents = (abs % MICRO_PER_USDC) / 10_000n
  const body = `${whole.toString()}.${cents.toString().padStart(2, "0")}`
  return negative ? `-${body}` : body
}

/** Constant-product AMM quote (0.05% fee = 9995/10000) in integer base units. */
export function quoteEthForUsdcMicro(amountInWei: bigint, pool: PracticePoolState): bigint {
  if (amountInWei <= 0n || pool.ethReserveWei <= 0n || pool.usdcReserveMicro <= 0n) return 0n
  const amountInWithFee = amountInWei * 9995n
  const numerator = amountInWithFee * pool.usdcReserveMicro
  const denominator = pool.ethReserveWei * 10000n + amountInWithFee
  return numerator / denominator
}

export interface RealSwapPreview {
  readonly tx: TransactionRequest
  readonly receipt: SimulationReceipt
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

function encodeSwapCalldata(amountInWei: bigint, minOutMicro: bigint): HexString {
  const selector = "04e45aaf"
  const a = amountInWei.toString(16).padStart(64, "0")
  const b = minOutMicro.toString(16).padStart(64, "0")
  return `0x${selector}${a}${b}`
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
): Effect.Effect<RealSwapPreview, { readonly message: string }, HostServices> {
  return Effect.gen(function* () {
    const node = yield* StaxNode
    const wallet = yield* WalletService
    const account = yield* wallet.getAccount()
    const snapshot = yield* node.getAccount(account).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    if (amountInWei > snapshot.balanceWei) {
      return yield* Effect.fail({
        message: `You have ${formatWeiToEth(snapshot.balanceWei)} ETH on your local testnet. Run /faucet or open Local testnet to mint +1 test ETH.`,
      })
    }

    const expectedOutUsdcMicro =
      targetContract === PRACTICE_SWAP_CONTRACT
        ? quoteEthForUsdcMicro(amountInWei, pool)
        : 0n
    const now = Date.now()
    const tx: TransactionRequest = {
      chainId: node.chainId,
      from: account,
      to: targetContract,
      data: encodeSwapCalldata(amountInWei, expectedOutUsdcMicro),
      valueWei: amountInWei,
      nonce: pool.nonce,
      gasLimit: 150_000n,
      expiresAt: now + 60_000,
    }

    const receipt = yield* node.simulateBeforeSign(tx, now).pipe(
      Effect.mapError((e) => ({ message: e.reason })),
    )
    if (!receipt.succeeded) {
      return yield* Effect.fail({
        message: "This transaction would revert on the local fork.",
      })
    }

    return {
      tx,
      receipt,
      amountInWei,
      expectedOutUsdcMicro,
      ethDisplay: formatWeiToEth(amountInWei),
      usdcDisplay: formatMicroToUsdc(expectedOutUsdcMicro),
      gasUsedDisplay: receipt.gasUsed.toLocaleString("en-US"),
      blockNumberDisplay: receipt.forkBlockNumber.toLocaleString("en-US"),
      simulatedAtTime: formatWallClock(receipt.simulatedAtMs),
    }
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
