import type { EthAddress } from "@stax/core"

export type TokenStandard = "native" | "erc20" | "erc721" | "erc1155"

export type TokenRiskFlag =
  | "unverified_token"
  | "unknown_spender"
  | "unlimited_approval"
  | "fee_on_transfer"

export interface IndexedTokenMetadata {
  readonly address: EthAddress
  readonly chainId: number
  readonly symbol: string
  readonly name: string
  readonly decimals: number
  readonly standard: TokenStandard
  readonly verified: boolean
  readonly tokenLists: ReadonlyArray<string>
  readonly riskFlags: ReadonlyArray<TokenRiskFlag>
  readonly usdPriceHint?: number
  readonly storageBalanceSlot?: number
  readonly storageAllowanceSlot?: number
}

export interface IndexedContractMetadata {
  readonly address: EthAddress
  readonly chainId: number
  readonly name: string
  readonly protocol: string
  readonly verified: boolean
  readonly lists: ReadonlyArray<string>
}

export const NATIVE_ETH_ADDRESS: EthAddress = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
export const BASE_WETH_ADDRESS: EthAddress = "0x4200000000000000000000000000000000000006"
export const BASE_USDC_ADDRESS: EthAddress = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
export const BASE_USDBC_ADDRESS: EthAddress = "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca"
export const BASE_CBBTC_ADDRESS: EthAddress = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf"
export const BASE_CBETH_ADDRESS: EthAddress = "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22"
export const BASE_DAI_ADDRESS: EthAddress = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb"
export const BASE_AERO_ADDRESS: EthAddress = "0x940181a94a35a4569e4529a3cdfb74e38fd98631"
export const BASE_SWAP_ROUTER02: EthAddress = "0x2626664c2603336e57b271c5c0b26f421741e481"
export const BASE_ETH_USDC_POOL: EthAddress = "0xd0b53d9277642d899df5c87a3966a349a798f224"
export const PERMIT2_ADDRESS: EthAddress = "0x000000000022d473030f116ddee9f6b43ac78ba3"

export const POPULAR_TOKEN_LISTS = [
  "Superchain Token List",
  "Uniswap Default List",
  "CoinGecko Verified",
] as const

const TOKEN_INDEX: ReadonlyArray<IndexedTokenMetadata> = [
  // Base (8453)
  {
    address: NATIVE_ETH_ADDRESS,
    chainId: 8453,
    symbol: "ETH",
    name: "Ether",
    decimals: 18,
    standard: "native",
    verified: true,
    tokenLists: ["Native Gas Asset", "Superchain Token List"],
    riskFlags: [],
    usdPriceHint: 2850,
  },
  {
    address: BASE_WETH_ADDRESS,
    chainId: 8453,
    symbol: "WETH",
    name: "Wrapped Ether",
    decimals: 18,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 2850,
    storageBalanceSlot: 3,
    storageAllowanceSlot: 4,
  },
  {
    address: BASE_USDC_ADDRESS,
    chainId: 8453,
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1,
    storageBalanceSlot: 9,
    storageAllowanceSlot: 10,
  },
  {
    address: BASE_USDBC_ADDRESS,
    chainId: 8453,
    symbol: "USDbC",
    name: "USD Base Coin (Bridged)",
    decimals: 6,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1,
    storageBalanceSlot: 9,
    storageAllowanceSlot: 10,
  },
  {
    address: BASE_CBBTC_ADDRESS,
    chainId: 8453,
    symbol: "cbBTC",
    name: "Coinbase Wrapped BTC",
    decimals: 8,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 96000,
    storageBalanceSlot: 9,
    storageAllowanceSlot: 10,
  },
  {
    address: BASE_CBETH_ADDRESS,
    chainId: 8453,
    symbol: "cbETH",
    name: "Coinbase Wrapped Staked ETH",
    decimals: 18,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 3080,
    storageBalanceSlot: 0,
    storageAllowanceSlot: 1,
  },
  {
    address: BASE_DAI_ADDRESS,
    chainId: 8453,
    symbol: "DAI",
    name: "Dai Stablecoin",
    decimals: 18,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1,
    storageBalanceSlot: 0,
    storageAllowanceSlot: 1,
  },
  {
    address: BASE_AERO_ADDRESS,
    chainId: 8453,
    symbol: "AERO",
    name: "Aerodrome",
    decimals: 18,
    standard: "erc20",
    verified: true,
    tokenLists: ["Superchain Token List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1.4,
    storageBalanceSlot: 0,
    storageAllowanceSlot: 1,
  },
  // Ethereum Mainnet (1)
  {
    address: NATIVE_ETH_ADDRESS,
    chainId: 1,
    symbol: "ETH",
    name: "Ether",
    decimals: 18,
    standard: "native",
    verified: true,
    tokenLists: ["Native Gas Asset"],
    riskFlags: [],
    usdPriceHint: 2850,
  },
  {
    address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    chainId: 1,
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    standard: "erc20",
    verified: true,
    tokenLists: ["Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1,
    storageBalanceSlot: 9,
    storageAllowanceSlot: 10,
  },
  {
    address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    chainId: 1,
    symbol: "WETH",
    name: "Wrapped Ether",
    decimals: 18,
    standard: "erc20",
    verified: true,
    tokenLists: ["Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 2850,
    storageBalanceSlot: 3,
    storageAllowanceSlot: 4,
  },
  {
    address: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    chainId: 1,
    symbol: "USDT",
    name: "Tether USD",
    decimals: 6,
    standard: "erc20",
    verified: true,
    tokenLists: ["Uniswap Default List", "CoinGecko Verified"],
    riskFlags: [],
    usdPriceHint: 1,
    storageBalanceSlot: 2,
    storageAllowanceSlot: 5,
  },
]

const CONTRACT_INDEX: ReadonlyArray<IndexedContractMetadata> = [
  {
    address: BASE_SWAP_ROUTER02,
    chainId: 8453,
    name: "Uniswap V3 SwapRouter02",
    protocol: "Uniswap V3",
    verified: true,
    lists: ["Uniswap Official Deployments", "Base Verified"],
  },
  {
    address: BASE_ETH_USDC_POOL,
    chainId: 8453,
    name: "Uniswap V3 WETH/USDC 0.05% Pool",
    protocol: "Uniswap V3",
    verified: true,
    lists: ["Uniswap Official Deployments"],
  },
  {
    address: PERMIT2_ADDRESS,
    chainId: 8453,
    name: "Uniswap Permit2",
    protocol: "Uniswap",
    verified: true,
    lists: ["Uniswap Official Deployments"],
  },
  {
    address: BASE_USDC_ADDRESS,
    chainId: 8453,
    name: "USD Coin (FiatTokenProxy)",
    protocol: "Circle",
    verified: true,
    lists: ["Superchain Token List", "Uniswap Default List"],
  },
  {
    address: BASE_WETH_ADDRESS,
    chainId: 8453,
    name: "WETH9 (Base Predeploy)",
    protocol: "OP Stack",
    verified: true,
    lists: ["Superchain Token List"],
  },
  {
    address: "0x8a3e000000000000000000000000000000004f91",
    chainId: 8453,
    name: "Stax Local TipJar",
    protocol: "Stax Local Testnet",
    verified: false,
    lists: ["Local Testnet"],
  },
  {
    address: "0x1111111111111111111111111111111111111111",
    chainId: 8453,
    name: "Your Local Wallet",
    protocol: "Stax Wallet",
    verified: true,
    lists: ["Local Session"],
  },
  {
    address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
    chainId: 8453,
    name: "Secondary Test Wallet",
    protocol: "Stax Wallet",
    verified: true,
    lists: ["Local Session"],
  },
  {
    address: "0x3f91a04c8b201e77d41c92a1e8f0043b9a2c0000",
    chainId: 8453,
    name: "Unverified Spender Contract",
    protocol: "Unknown",
    verified: false,
    lists: [],
  },
]

const tokenMap = new Map<string, IndexedTokenMetadata>()
for (const token of TOKEN_INDEX) {
  tokenMap.set(`${token.chainId}:${token.address.toLowerCase()}`, token)
}

const contractMap = new Map<string, IndexedContractMetadata>()
for (const contract of CONTRACT_INDEX) {
  contractMap.set(`${contract.chainId}:${contract.address.toLowerCase()}`, contract)
}

export function listIndexedTokens(chainId = 8453): ReadonlyArray<IndexedTokenMetadata> {
  return TOKEN_INDEX.filter((t) => t.chainId === chainId)
}

export function resolveIndexedToken(
  address: EthAddress,
  chainId = 8453,
): IndexedTokenMetadata {
  const norm = address.toLowerCase()
  const hit = tokenMap.get(`${chainId}:${norm}`) ?? tokenMap.get(`8453:${norm}`) ?? tokenMap.get(`1:${norm}`)
  if (hit) return hit
  return {
    address: norm,
    chainId,
    symbol: `TKN-${norm.slice(2, 6).toUpperCase()}`,
    name: `Unverified Token (${norm.slice(0, 6)}...${norm.slice(-4)})`,
    decimals: 18,
    standard: "erc20",
    verified: false,
    tokenLists: [],
    riskFlags: ["unverified_token"],
  }
}

export function resolveIndexedContract(
  address: EthAddress,
  chainId = 8453,
): IndexedContractMetadata | null {
  const norm = address.toLowerCase()
  return contractMap.get(`${chainId}:${norm}`) ?? contractMap.get(`8453:${norm}`) ?? null
}

export function formatTokenUnits(raw: bigint, decimals: number, maxFraction = 6): string {
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  const scale = 10n ** BigInt(decimals)
  const whole = abs / scale
  const frac = (abs % scale).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "")
  const sign = neg ? "-" : ""
  return frac.length > 0 ? `${sign}${whole.toString()}.${frac}` : `${sign}${whole.toString()}`
}
