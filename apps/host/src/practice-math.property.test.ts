import { describe, expect, it } from "bun:test"
import {
  INITIAL_PRACTICE_POOL,
  MICRO_PER_USDC,
  WEI_PER_ETH,
  formatMicroToUsdc,
  formatPreviewEth,
  formatWeiToEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
  simulationAmounts,
  type PracticePoolState,
} from "./practice-math.ts"

const SEED = 1470689314n
const CASES = 400
const MASK_64 = (1n << 64n) - 1n

/** SplitMix64 draws. `sized` picks a bit width first so small and large magnitudes both appear. */
function makeRandom(seed: bigint) {
  let state = seed & MASK_64
  const next = () => {
    state = (state + 0x9e3779b97f4a7c15n) & MASK_64
    let z = state
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64
    return z ^ (z >> 31n)
  }
  const below = (limit: bigint) => ((next() << 64n) | next()) % limit
  const sized = (maxBits: bigint) => 1n + below(1n << (1n + below(maxBits)))
  const pool = (): PracticePoolState => ({
    ...INITIAL_PRACTICE_POOL,
    ethReserveWei: WEI_PER_ETH / 1_000n + sized(80n),
    usdcReserveMicro: MICRO_PER_USDC + sized(50n),
  })
  return { below, sized, pool }
}

const label = (index: number, pool: PracticePoolState, ...amounts: ReadonlyArray<bigint>) =>
  `seed=${SEED} case=${index} eth=${pool.ethReserveWei} usdc=${pool.usdcReserveMicro} amounts=${amounts.join(",")}`

describe("practice swap quote properties", () => {
  it("returns the largest output that preserves the fee-adjusted constant product", () => {
    // 10,000 wei less the 0.05% fee equals the 9,995 wei reserve, so exactly half the USDC leaves.
    const half = { ...INITIAL_PRACTICE_POOL, ethReserveWei: 9_995n, usdcReserveMicro: 1_000n }
    expect(quoteEthForUsdcMicro(10_000n, half)).toBe(500n)
    expect(quoteEthForUsdcMicro(9_999n, half)).toBe(499n)

    const random = makeRandom(SEED)
    for (let i = 0; i < CASES; i++) {
      const pool = random.pool()
      const amount = random.sized(80n)
      const out = quoteEthForUsdcMicro(amount, pool)
      const product = pool.ethReserveWei * 10_000n * pool.usdcReserveMicro
      const ethAfter = pool.ethReserveWei * 10_000n + amount * 9_995n
      const message = label(i, pool, amount)
      expect(out >= 0n && out < pool.usdcReserveMicro, message).toBe(true)
      expect(ethAfter * (pool.usdcReserveMicro - out) >= product, message).toBe(true)
      expect(ethAfter * (pool.usdcReserveMicro - out - 1n) < product, message).toBe(true)
    }
  })

  it("crosses each output target at the exact minimum input", () => {
    const random = makeRandom(SEED + 1n)
    for (let i = 0; i < CASES; i++) {
      const pool = i === 0 ? INITIAL_PRACTICE_POOL : random.pool()
      // Even cases find the first input that yields a nonzero output.
      const target = i % 2 === 0 ? 1n : 1n + random.below(pool.usdcReserveMicro - 1n)
      const divisor = 9_995n * (pool.usdcReserveMicro - target)
      const minimumIn = (target * pool.ethReserveWei * 10_000n + divisor - 1n) / divisor
      const message = label(i, pool, target, minimumIn)
      expect(quoteEthForUsdcMicro(minimumIn, pool) >= target, message).toBe(true)
      expect(quoteEthForUsdcMicro(minimumIn - 1n, pool) < target, message).toBe(true)
    }
  })

  it("holds under input growth, ETH unit scaling and trade splitting", () => {
    const random = makeRandom(SEED + 2n)
    for (let i = 0; i < CASES; i++) {
      const pool = random.pool()
      const first = random.sized(75n)
      const second = random.sized(75n)
      const scale = 1n + random.sized(20n)
      const message = label(i, pool, first, second, scale)
      const firstOut = quoteEthForUsdcMicro(first, pool)
      const wholeOut = quoteEthForUsdcMicro(first + second, pool)
      expect(wholeOut >= firstOut, message).toBe(true)

      const scaledPool = { ...pool, ethReserveWei: pool.ethReserveWei * scale }
      expect(quoteEthForUsdcMicro(first * scale, scaledPool), message).toBe(firstOut)

      // Splitting one trade across the updated reserves can never beat the single trade.
      const poolAfterFirst = {
        ...pool,
        ethReserveWei: pool.ethReserveWei + first,
        usdcReserveMicro: pool.usdcReserveMicro - firstOut,
      }
      expect(firstOut + quoteEthForUsdcMicro(second, poolAfterFirst) <= wholeOut, message).toBe(true)
    }
  })
})

describe("practice decimal amount properties", () => {
  it("separates one wei from zero and rejects a nineteenth decimal place", () => {
    const oneWei = `0.${"0".repeat(17)}1`
    const tooPrecise = `0.${"0".repeat(18)}1`
    expect(parseEthToWei(oneWei)).toBe(1n)
    expect(parseEthToWei(`0.${"0".repeat(18)}`)).toBeNull()
    expect(parseEthToWei(tooPrecise)).toBeNull()
    expect(simulationAmounts("0", "0", 7n)).toEqual({ valueWei: 0n, fromBalanceWei: 0n })
    expect(simulationAmounts(" ", oneWei, 7n)).toEqual({ valueWei: 7n, fromBalanceWei: 1n })
    expect(simulationAmounts(tooPrecise, undefined)).toHaveProperty("error")
    expect(simulationAmounts("1", tooPrecise)).toHaveProperty("error")
  })

  it("round-trips every wei and truncates shorter displays without overstating them", () => {
    const random = makeRandom(SEED + 3n)
    for (let i = 0; i < CASES; i++) {
      const wei = random.sized(90n)
      const decimals = Number(random.below(19n))
      const message = `seed=${SEED} case=${i} wei=${wei} decimals=${decimals}`
      expect(parseEthToWei(formatPreviewEth(wei)), message).toBe(wei)

      const step = 10n ** BigInt(18 - decimals)
      const shown = parseEthToWei(formatWeiToEth(wei, decimals)) ?? 0n
      expect(shown, message).toBe(wei - (wei % step))

      const usdc = formatMicroToUsdc(wei)
      expect(usdc, message).toMatch(/^\d+\.\d{2}$/)
      expect(BigInt(usdc.replace(".", "")), message).toBe(wei / 10_000n)
    }
  })
})
