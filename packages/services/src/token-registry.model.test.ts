import { describe, expect, it } from "bun:test"
import {
  BASE_CBBTC_ADDRESS,
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  NATIVE_ETH_ADDRESS,
  formatTokenUnits,
  listIndexedTokens,
  resolveIndexedContract,
  resolveIndexedToken,
} from "./token-registry.ts"

// Invert the display at its requested precision. A canonical decimal has a unique
// spelling once we fix its sign (including negative dust) and its scaled integer.
function checkDisplay(raw: bigint, decimals: number, maxFraction: number) {
  const text = formatTokenUnits(raw, decimals, maxFraction)
  const context = `formatTokenUnits(${raw}, ${decimals}, ${maxFraction}) returned "${text}"`
  const precision = Math.min(decimals, maxFraction)
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d*[1-9]))?$/.exec(text)
  if (!match) throw new Error(`Noncanonical decimal: ${context}`)
  const [, sign, whole, fraction = ""] = match
  expect(sign, context).toBe(raw < 0n ? "-" : "")
  expect(fraction.length, context).toBeLessThanOrEqual(precision)

  // One signed division rounds toward zero, independent of how the formatter
  // splits the magnitude into whole and fractional parts and trims zeros.
  const displayed = BigInt(`${sign}${whole}${fraction.padEnd(precision, "0")}`)
  expect(displayed, context).toBe(raw / 10n ** BigInt(decimals - precision))
}

describe("formatTokenUnits finite decimal model", () => {
  it("truncates every signed amount from -1001 through 1001 at scales 0..4 and caps 0..5", () => {
    for (let raw = -1001n; raw <= 1001n; raw++) {
      for (let decimals = 0; decimals <= 4; decimals++) {
        for (let cap = 0; cap <= 5; cap++) checkDisplay(raw, decimals, cap)
      }
    }
  })

  it("truncates uint256 max at every pair of uint8 scale and precision cap", () => {
    const max = (1n << 256n) - 1n
    for (let decimals = 0; decimals <= 255; decimals++) {
      for (let cap = 0; cap <= 255; cap++) checkDisplay(max, decimals, cap)
    }
  })
})

describe("token registry lookup and display", () => {
  const unlistedChain = 42161
  const uppercaseAddress = (address: string) => `0x${address.slice(2).toUpperCase()}` as const

  it("uses the indexed decimals and defaults to six displayed places without rounding", () => {
    const raw = 1_234_567_899_999_999_999n
    for (const [address, expected] of [
      [BASE_USDC_ADDRESS, "1234567899999.999999"],
      [BASE_CBBTC_ADDRESS, "12345678999.999999"],
      [NATIVE_ETH_ADDRESS, "1.234567"],
    ] as const) {
      const token = resolveIndexedToken(address)
      expect(formatTokenUnits(raw, token.decimals)).toBe(expected)
    }
  })

  it("round-trips every listing by chain and case-insensitive address, including shared ETH", () => {
    for (const chainId of [1, 8453]) {
      const tokens = listIndexedTokens(chainId)
      const addresses = new Set(tokens.map((token) => token.address.toLowerCase()))
      expect(addresses.has(NATIVE_ETH_ADDRESS)).toBe(true)
      expect(addresses.size).toBe(tokens.length)
      for (const token of tokens) {
        expect(token.chainId).toBe(chainId)
        expect(resolveIndexedToken(uppercaseAddress(token.address), chainId)).toEqual(token)
      }
    }
  })

  it("prefers Base then mainnet for fallback without adding entries to the requested chain", () => {
    const native = uppercaseAddress(NATIVE_ETH_ADDRESS)
    const base = resolveIndexedToken(native, 8453)
    expect(resolveIndexedToken(native)).toEqual(base)
    expect(resolveIndexedToken(native, unlistedChain)).toEqual(base)

    const usdt = "0xdAC17F958D2ee523a2206206994597C13D831ec7"
    expect(resolveIndexedToken(usdt, 8453)).toMatchObject({ chainId: 1, symbol: "USDT" })
    expect(resolveIndexedContract(usdt, 8453)).toBeNull()
    expect(listIndexedTokens(unlistedChain)).toEqual([])
  })

  it("keeps a Base contract fallback separate from an unlisted token on the requested chain", () => {
    const router = uppercaseAddress(BASE_SWAP_ROUTER02)
    expect(resolveIndexedContract(router, unlistedChain)).toMatchObject({
      address: BASE_SWAP_ROUTER02,
      chainId: 8453,
      protocol: "Uniswap V3",
    })
    expect(resolveIndexedToken(router, unlistedChain)).toMatchObject({
      address: BASE_SWAP_ROUTER02,
      chainId: unlistedChain,
      symbol: "TKN-2626",
      name: "Unverified Token (0x2626…e481)",
      verified: false,
      riskFlags: ["unverified_token"],
    })
  })
})
