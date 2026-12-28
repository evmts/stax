import type { EthAddress } from "@stax/core"

export const WEI_PER_ETH = 1_000_000_000_000_000_000n
export const MICRO_PER_USDC = 1_000_000n

/**
 * Snapshot of the local chain's WETH/USDC pool and the practice account, read from contract
 * storage (integer base units only, zero floats). Genesis holds 50 WETH / 142,500 USDC
 * (~2,850 USDC/ETH) in the pool and 250 USDC in the practice account.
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
  userUsdcMicro: 250n * MICRO_PER_USDC,
  nonce: 0,
}

export const PRACTICE_SWAP_CONTRACT: EthAddress = "0x2626664c2603336E57B271c5C0b26F421741e481"
export const PRACTICE_TIP_CONTRACT: EthAddress = "0x3333333333333333333333333333333333333333"
export const PRACTICE_ACCOUNT: EthAddress = "0x1111111111111111111111111111111111111111"

/** Parse a user decimal ETH string cleanly into integer wei without IEEE-754 float math. */
function parseNonNegativeEth(raw: string): bigint | null {
  const trimmed = raw.trim()
  if (!/^\d+(\.\d{0,18})?$/.test(trimmed)) return null
  const [wholeStr, fracStr = ""] = trimmed.split(".")
  const whole = BigInt(wholeStr || "0")
  const fracPadded = fracStr.padEnd(18, "0")
  return whole * WEI_PER_ETH + BigInt(fracPadded)
}

/** Swap and tip entry require a positive amount. */
export function parseEthToWei(raw: string): bigint | null {
  const wei = parseNonNegativeEth(raw)
  return wei !== null && wei > 0n ? wei : null
}

/** Simulation values can be zero. An empty balance leaves the override unset. */
export function simulationAmounts(valueEth: string | undefined, balanceEth: string | undefined, fallbackWei = 0n) {
  const valueWei = valueEth?.trim() ? parseNonNegativeEth(valueEth) : fallbackWei
  if (valueWei === null) return { error: "Enter a valid ETH value with up to 18 decimal places." } as const
  const fromBalanceWei = balanceEth?.trim() ? parseNonNegativeEth(balanceEth) : undefined
  if (fromBalanceWei === null) return { error: "Enter a valid ETH balance with up to 18 decimal places." } as const
  return { valueWei, fromBalanceWei } as const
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

/** Transaction previews and settlement labels must retain every wei. */
export function formatPreviewEth(wei: bigint): string {
  return formatWeiToEth(wei, 18)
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
export function quoteEthForUsdcMicro(
  amountInWei: bigint,
  pool: Pick<PracticePoolState, "ethReserveWei" | "usdcReserveMicro">,
): bigint {
  if (amountInWei <= 0n || pool.ethReserveWei <= 0n || pool.usdcReserveMicro <= 0n) return 0n
  const amountInWithFee = amountInWei * 9995n
  const numerator = amountInWithFee * pool.usdcReserveMicro
  const denominator = pool.ethReserveWei * 10000n + amountInWithFee
  return numerator / denominator
}
