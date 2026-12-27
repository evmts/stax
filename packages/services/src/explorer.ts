import { Context, Effect, Layer } from "effect"
import { NodeReadError, type EthAddress, type HexString } from "@stax/core"
import {
  resolveIndexedContract,
  resolveIndexedToken,
  type IndexedContractMetadata,
  type IndexedTokenMetadata,
} from "./token-registry.ts"

export type ExplorerTier = "l1_memory_lru" | "l2_local_fork" | "l3_minimal_indexer" | "l4_upstream_rpc"

export interface BlockSummary {
  readonly number: bigint
  readonly hash: HexString
  readonly timestamp: number
  readonly txCount: number
  readonly source: ExplorerTier
}

export interface AddressActivity {
  readonly address: EthAddress
  readonly txHashes: ReadonlyArray<HexString>
  readonly source: ExplorerTier
}

export interface ExplorerServiceShape {
  readonly getBlock: (blockNumber: bigint) => Effect.Effect<BlockSummary, NodeReadError>
  readonly getAddressActivity: (address: EthAddress) => Effect.Effect<AddressActivity, NodeReadError>
  readonly seedBlock: (block: Omit<BlockSummary, "source">, tier?: ExplorerTier) => Effect.Effect<void>
  readonly resolveToken: (
    address: EthAddress,
    chainId?: number,
  ) => Effect.Effect<IndexedTokenMetadata>
  readonly resolveContract: (
    address: EthAddress,
    chainId?: number,
  ) => Effect.Effect<IndexedContractMetadata | null>
}

export class ExplorerService extends Context.Service<ExplorerService, ExplorerServiceShape>()(
  "@stax/services/ExplorerService",
) {}

export function makeMemoryExplorerService(): ExplorerServiceShape {
  const l1 = new Map<bigint, BlockSummary>()
  // Blocks whose L1 entry was copied from a lower tier rather than seeded into L1 directly.
  const promoted = new Set<bigint>()
  const l2 = new Map<bigint, BlockSummary>()
  const l4 = new Map<bigint, BlockSummary>()
  const activity = new Map<string, ReadonlyArray<HexString>>()

  return {
    getBlock: (blockNumber) =>
      Effect.gen(function* () {
        const hit1 = l1.get(blockNumber)
        if (hit1) return hit1
        const hit2 = l2.get(blockNumber)
        if (hit2) {
          l1.set(blockNumber, { ...hit2, source: "l1_memory_lru" })
          promoted.add(blockNumber)
          return hit2
        }
        const hit4 = l4.get(blockNumber)
        if (hit4) {
          l1.set(blockNumber, { ...hit4, source: "l1_memory_lru" })
          promoted.add(blockNumber)
          return hit4
        }
        return yield* Effect.fail(
          new NodeReadError({
            method: "explorer_getBlock",
            reason: `Block ${blockNumber.toString()} not found across L1-L4 tiers`,
          }),
        )
      }),

    getAddressActivity: (address) =>
      Effect.succeed({
        address,
        txHashes: activity.get(address.toLowerCase()) ?? [],
        source: "l3_minimal_indexer" as const,
      }),

    seedBlock: (block, tier = "l4_upstream_rpc") =>
      Effect.sync(() => {
        const entry: BlockSummary = { ...block, source: tier }
        // A new seed replaces any copy that an earlier read promoted into L1.
        if (promoted.delete(block.number)) l1.delete(block.number)
        if (tier === "l1_memory_lru") l1.set(block.number, entry)
        else if (tier === "l2_local_fork") l2.set(block.number, entry)
        else l4.set(block.number, entry)
      }),

    resolveToken: (address, chainId = 8453) =>
      Effect.sync(() => resolveIndexedToken(address, chainId)),

    resolveContract: (address, chainId = 8453) =>
      Effect.sync(() => resolveIndexedContract(address, chainId)),
  }
}

export const ExplorerServiceMemory: Layer.Layer<ExplorerService> = Layer.sync(
  ExplorerService,
  makeMemoryExplorerService,
)
