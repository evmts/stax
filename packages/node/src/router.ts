import type { EthAddress, NodeMode } from "@stax/core"

export type NodeReadRequest =
  | { readonly kind: "block_by_number"; readonly blockNumber: bigint }
  | { readonly kind: "immutable_bytecode"; readonly address: EthAddress; readonly blockNumber?: bigint }
  | { readonly kind: "mutable_account"; readonly address: EthAddress }
  | { readonly kind: "address_history"; readonly address: EthAddress }

export interface NodeRouterState {
  readonly mode: NodeMode
  readonly forkBlockNumber?: bigint
  readonly epoch: number
  readonly inImmutableCache: boolean
  readonly inEpochCache: boolean
}

export type NodeReadTarget =
  | "lru_cache"
  | "local_evm"
  | "fork_engine"
  | "light_client_verified"
  | "upstream_rpc"
  | "minimal_indexer"

/**
 * Canonical persistent immutable cache key namespaced by `(chainId, blockNumber, address)`
 * so entries across chains, fork blocks, and addresses never collide.
 */
export function formatImmutableCacheKey(
  chainId: number,
  blockNumber: bigint,
  address: EthAddress,
): string {
  return `${chainId}:${blockNumber.toString(10)}:${address.toLowerCase()}`
}

/**
 * Pure local-first read router aligned with Explorer.NodeRead formal invariants:
 * - Address history routes to minimal_indexer (never raw block scans).
 * - In `trusted_fork` mode, mutable accounts and blocks above `forkBlockNumber` NEVER leak
 *   to `upstream_rpc` or `minimal_indexer`; they hit current-epoch LRU or `fork_engine`.
 * - In `trusted_local` mode, all EVM reads stay strictly local (`lru_cache` or `local_evm`).
 * - Immutable finalized bytecode hits `lru_cache` regardless of mutable epoch resets.
 */
export function routeNodeRead(
  request: NodeReadRequest,
  state: NodeRouterState,
): NodeReadTarget {
  switch (request.kind) {
    case "address_history":
      return "minimal_indexer"

    case "immutable_bytecode": {
      if (state.inImmutableCache) return "lru_cache"
      if (state.mode === "trusted_local") return "local_evm"
      if (state.mode === "light_client") return "light_client_verified"
      // trusted_fork: bytecode deployed at or below fork block may hydrate from upstream;
      // newly deployed fork bytecode resolves inside fork_engine.
      if (
        state.forkBlockNumber !== undefined &&
        request.blockNumber !== undefined &&
        request.blockNumber <= state.forkBlockNumber
      ) {
        return "upstream_rpc"
      }
      return "fork_engine"
    }

    case "mutable_account": {
      if (state.inEpochCache) return "lru_cache"
      if (state.mode === "trusted_local") return "local_evm"
      if (state.mode === "trusted_fork") return "fork_engine"
      return "light_client_verified"
    }

    case "block_by_number": {
      if (state.mode === "trusted_local") {
        return state.inImmutableCache ? "lru_cache" : "local_evm"
      }
      if (state.mode === "trusted_fork") {
        const fb = state.forkBlockNumber ?? 0n
        if (request.blockNumber > fb) {
          return state.inEpochCache ? "lru_cache" : "fork_engine"
        }
        return state.inImmutableCache ? "lru_cache" : "upstream_rpc"
      }
      return state.inImmutableCache ? "lru_cache" : "light_client_verified"
    }
  }
}

/**
 * Epoch-partitioned cache:
 * - Immutable finalized bytecode & historical blocks survive epoch invalidation, keyed by
 *   `${chainId}:${blockNumber}:${address}`.
 * - Mutable balances/nonces/fork-local bytecode/fork-tip blocks reset cleanly whenever
 *   `advanceEpoch()` or `resetFork()` runs.
 */
export class EpochStateCache {
  private _epoch = 0
  private readonly immutableEntries = new Map<string, string>()
  private readonly mutableEntries = new Map<string, { readonly epoch: number; readonly value: string }>()

  get epoch(): number {
    return this._epoch
  }

  getImmutable(key: string): string | undefined {
    return this.immutableEntries.get(key)
  }

  setImmutable(key: string, value: string): void {
    this.immutableEntries.set(key, value)
  }

  getMutable(key: string): string | undefined {
    const hit = this.mutableEntries.get(key)
    if (!hit || hit.epoch !== this._epoch) return undefined
    return hit.value
  }

  setMutable(key: string, value: string): void {
    this.mutableEntries.set(key, { epoch: this._epoch, value })
  }

  advanceEpoch(): number {
    this._epoch += 1
    this.mutableEntries.clear()
    return this._epoch
  }

  resetFork(): number {
    return this.advanceEpoch()
  }
}
