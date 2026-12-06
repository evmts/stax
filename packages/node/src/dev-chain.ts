import type { EthAddress } from "@stax/core"
import {
  BASE_ETH_USDC_POOL,
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  NATIVE_ETH_ADDRESS,
} from "@stax/services"
import { deriveMappingSlot, padUint256Hex } from "./abi-inspector.ts"
import { DEV_CONTRACT_BYTECODE } from "./dev-contracts.ts"
import type { StorageLayout } from "./trace-simulator.ts"
import type { GenesisAccount, GenesisAlloc } from "./world-state.ts"

/**
 * Genesis of the Stax local development chain.
 *
 * Every contract here is real runtime bytecode compiled from
 * `contracts/src/StaxDevContracts.sol`. Token balances and pool reserves are written to
 * the storage slots the Solidity layout assigns, so the first transaction already runs
 * against a consistent WETH/USDC pool.
 */

export const DEV_TIP_JAR: EthAddress = "0x3333333333333333333333333333333333333333"
/** A tip jar that appears in no contract registry. */
export const DEV_UNLISTED_TIP_JAR: EthAddress = "0x8a3e000000000000000000000000000000004f91"
/** Unlisted ERC-20 tokens. Neither appears on any token list. */
export const DEV_UNLISTED_SPENDER_TOKEN: EthAddress = "0x3f91a04c8b201e77d41c92a1e8f0043b9a2c0000"
export const DEV_UNLISTED_TOKEN: EthAddress = "0xdead00000000000000000000000000000000babe"
export const DEV_ALWAYS_REVERT: EthAddress = "0x00000000000000000000000000000000000fa110"
export const DEV_COUNTER: EthAddress = "0x000000000000000000000000000000000c0ffee0"
/** EIP-1967 proxy whose implementation is `DEV_COUNTER`. */
export const DEV_COUNTER_PROXY: EthAddress = "0x000000000000000000000000000000000c0ffee1"

export const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

/** Storage layout of `DevERC20`: slot 0 `balanceOf`, slot 1 `allowance`, slot 2 `totalSupply`. */
export const DEV_ERC20_BALANCE_SLOT = 0n
export const DEV_ERC20_ALLOWANCE_SLOT = 1n
export const DEV_ERC20_TOTAL_SUPPLY_SLOT = 2n
/** Storage layout of `DevPool`: slot 0 `reserveWeth`, slot 1 `reserveUsdc`. */
export const DEV_POOL_RESERVE_WETH_SLOT = 0n
export const DEV_POOL_RESERVE_USDC_SLOT = 1n
/** Storage layout of `DevTipJar`: slot 0 `tips`, slot 1 `totalTips`. */
export const DEV_TIP_JAR_TIPS_SLOT = 0n
export const DEV_TIP_JAR_TOTAL_SLOT = 1n

export interface DevChainGenesisOptions {
  /** Externally owned accounts and their ETH balance in wei. */
  readonly accounts: Readonly<Record<string, bigint>>
  /** USDC held by each account, in micro USDC. */
  readonly usdcBalances?: Readonly<Record<string, bigint>>
  /** Unlisted token units held by each account, in both unlisted tokens. */
  readonly unlistedTokenBalances?: Readonly<Record<string, bigint>>
  readonly poolWethWei?: bigint
  readonly poolUsdcMicro?: bigint
}

function erc20Storage(balances: Readonly<Record<string, bigint>>): Record<string, string> {
  const storage: Record<string, string> = {}
  let total = 0n
  for (const [holder, amount] of Object.entries(balances)) {
    if (amount === 0n) continue
    storage[deriveMappingSlot(holder, DEV_ERC20_BALANCE_SLOT)] = padUint256Hex(amount)
    total += amount
  }
  storage[padUint256Hex(DEV_ERC20_TOTAL_SUPPLY_SLOT)] = padUint256Hex(total)
  return storage
}

function contract(bytecode: string, extra?: Partial<GenesisAccount>): GenesisAccount {
  return { balanceWei: 0n, nonce: 1, bytecode, ...extra }
}

export function devChainGenesis(options: DevChainGenesisOptions): GenesisAlloc {
  const poolWeth = options.poolWethWei ?? 50n * 10n ** 18n
  const poolUsdc = options.poolUsdcMicro ?? 142_500n * 10n ** 6n
  const unlisted = erc20Storage(options.unlistedTokenBalances ?? {})
  const alloc: Record<string, GenesisAccount> = {
    [BASE_USDC_ADDRESS]: contract(DEV_CONTRACT_BYTECODE.DevUSDC, {
      storage: erc20Storage({ ...(options.usdcBalances ?? {}), [BASE_ETH_USDC_POOL]: poolUsdc }),
    }),
    // WETH is backed one to one: the contract holds exactly the ETH it has wrapped.
    [BASE_WETH_ADDRESS]: contract(DEV_CONTRACT_BYTECODE.DevWETH9, {
      balanceWei: poolWeth,
      storage: erc20Storage({ [BASE_ETH_USDC_POOL]: poolWeth }),
    }),
    [BASE_ETH_USDC_POOL]: contract(DEV_CONTRACT_BYTECODE.DevPool, {
      storage: {
        [padUint256Hex(DEV_POOL_RESERVE_WETH_SLOT)]: padUint256Hex(poolWeth),
        [padUint256Hex(DEV_POOL_RESERVE_USDC_SLOT)]: padUint256Hex(poolUsdc),
      },
    }),
    [BASE_SWAP_ROUTER02]: contract(DEV_CONTRACT_BYTECODE.DevSwapRouter),
    [DEV_TIP_JAR]: contract(DEV_CONTRACT_BYTECODE.DevTipJar),
    [DEV_UNLISTED_TIP_JAR]: contract(DEV_CONTRACT_BYTECODE.DevTipJar),
    [DEV_UNLISTED_SPENDER_TOKEN]: contract(DEV_CONTRACT_BYTECODE.DevUnlistedToken, { storage: unlisted }),
    [DEV_UNLISTED_TOKEN]: contract(DEV_CONTRACT_BYTECODE.DevUnlistedToken, { storage: unlisted }),
    [DEV_ALWAYS_REVERT]: contract(DEV_CONTRACT_BYTECODE.DevAlwaysRevert),
    [DEV_COUNTER]: contract(DEV_CONTRACT_BYTECODE.DevCounter),
    [DEV_COUNTER_PROXY]: contract(DEV_CONTRACT_BYTECODE.DevProxy, {
      storage: { [EIP1967_IMPLEMENTATION_SLOT]: padUint256Hex(BigInt(DEV_COUNTER)) },
    }),
  }
  for (const [address, balanceWei] of Object.entries(options.accounts)) {
    alloc[address.toLowerCase()] = { balanceWei, nonce: 0 }
  }
  return alloc
}

const ERC20_LAYOUT = (token: EthAddress): StorageLayout => ({
  mappings: { 0: { name: "balances", token } },
  nestedMappings: { 1: { name: "allowances", token } },
  scalars: { 2: { name: "totalSupply", token } },
})
const TIP_JAR_LAYOUT: StorageLayout = {
  mappings: { 0: { name: "tips", token: NATIVE_ETH_ADDRESS } },
  scalars: { 1: { name: "totalTips", token: NATIVE_ETH_ADDRESS } },
}

/** Solidity storage layout of each genesis contract, for labelling storage diffs. */
export const DEV_CHAIN_STORAGE_LAYOUTS: Readonly<Record<string, StorageLayout>> = {
  [BASE_USDC_ADDRESS]: ERC20_LAYOUT(BASE_USDC_ADDRESS),
  [BASE_WETH_ADDRESS]: ERC20_LAYOUT(BASE_WETH_ADDRESS),
  [DEV_UNLISTED_SPENDER_TOKEN]: ERC20_LAYOUT(DEV_UNLISTED_SPENDER_TOKEN),
  [DEV_UNLISTED_TOKEN]: ERC20_LAYOUT(DEV_UNLISTED_TOKEN),
  [BASE_ETH_USDC_POOL]: {
    scalars: {
      0: { name: "reserveWeth", token: BASE_WETH_ADDRESS },
      1: { name: "reserveUsdc", token: BASE_USDC_ADDRESS },
    },
  },
  [DEV_TIP_JAR]: TIP_JAR_LAYOUT,
  [DEV_UNLISTED_TIP_JAR]: TIP_JAR_LAYOUT,
  [DEV_COUNTER]: { scalars: { 0: { name: "count" } } },
  [DEV_COUNTER_PROXY]: { scalars: { 0: { name: "count" } } },
}
