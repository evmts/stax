import { Context, Layer } from "effect"
import type { EthAddress, NodeMode, NodeReadError } from "@stax/core"
import {
  ExplorerService,
  ExplorerServiceMemory,
  ServiceRegistry,
  ServiceRegistryMemory,
  SyncService,
  SyncServiceMemory,
  VfsService,
  VfsServiceMemory,
  WalletService,
  WalletServiceMemory,
} from "@stax/services"
import {
  StaxNode,
  StaxNodeLayer,
  devChainGenesis,
  type ExecutionEngine,
  type UpstreamRpc,
} from "@stax/node"

export type HostPlatformKind = "web" | "electrobun"

export interface HostPlatformInfo {
  readonly kind: HostPlatformKind
  readonly origin: string
  readonly supportsNativeKeychain: boolean
  readonly supportsNativeZevm: boolean
}

export class HostPlatform extends Context.Service<HostPlatform, HostPlatformInfo>()(
  "@stax/host/HostPlatform",
) {}

export type HostServices =
  | HostPlatform
  | ServiceRegistry
  | WalletService
  | ExplorerService
  | VfsService
  | SyncService
  | StaxNode

/** USDC and unlisted-token balances the practice account starts with on the local chain. */
export const PRACTICE_INITIAL_USDC_MICRO = 250_000_000n
export const PRACTICE_INITIAL_UNLISTED_TOKEN = 1_000_000n * 10n ** 18n
/** Base fee of the local practice chain, in wei. Close to Base mainnet. */
export const PRACTICE_BASE_FEE_WEI = 5_000_000n

export interface HostLayersOptions {
  readonly platform: HostPlatformInfo
  readonly account: EthAddress
  /**
   * The real EVM. `ExecutionEngineWeb` in a browser bundle, `ExecutionEngineLocal` in Bun
   * and the desktop process.
   */
  readonly engineLayer: Layer.Layer<ExecutionEngine, NodeReadError>
  /** Defaults to `trusted_local`, the local development chain. */
  readonly nodeMode?: NodeMode
  readonly chainId?: number
  readonly initialBalanceWei?: bigint
  /** Required when `nodeMode` is `trusted_fork`. */
  readonly upstream?: UpstreamRpc
  readonly forkBlockNumber?: bigint
  readonly attestationSecret?: string
  readonly walletLayer?: Layer.Layer<WalletService>
  readonly nodeLayer?: Layer.Layer<StaxNode, NodeReadError>
  readonly vfsLayer?: Layer.Layer<VfsService>
}

function generateSessionAttestationSecret(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let hex = ""
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0")
  }
  return hex
}

/**
 * Pure DI boundary shared 100% between Web (`stack.tevm.sh`) and Electrobun (`apps/desktop`).
 *
 * `StaxNode` and `WalletService` share a per-session HMAC attestation secret, so the wallet
 * signs only receipts this node produced from a real EVM execution.
 *
 * In `trusted_local` mode the node runs the local development chain, whose genesis holds
 * real compiled contracts (WETH, USDC, pool, router, tip jar), and the wallet is scoped to
 * `local_dev`. In `trusted_fork` mode the node pins an upstream block and the wallet is
 * scoped to `canonical`, so it refuses any receipt whose state was overridden locally.
 */
export function makeHostLayers(options: HostLayersOptions): Layer.Layer<HostServices, NodeReadError> {
  const attestationSecret = options.attestationSecret ?? generateSessionAttestationSecret()
  const platformLayer = Layer.succeed(HostPlatform, options.platform)
  const nodeMode = options.nodeMode ?? "trusted_local"
  const walletLayer =
    options.walletLayer ??
    WalletServiceMemory(options.account, attestationSecret, nodeMode === "trusted_local" ? "local_dev" : "canonical")
  const nodeLayer =
    options.nodeLayer ??
    StaxNodeLayer(
      nodeMode === "trusted_local"
        ? {
            mode: nodeMode,
            chainId: options.chainId ?? 8453,
            attestationSecret,
            baseFeePerGas: PRACTICE_BASE_FEE_WEI,
            ...(options.forkBlockNumber !== undefined ? { forkBlockNumber: options.forkBlockNumber } : {}),
            initialAccounts: devChainGenesis({
              accounts: { [options.account]: options.initialBalanceWei ?? 1_000_000_000_000_000_000n },
              usdcBalances: { [options.account]: PRACTICE_INITIAL_USDC_MICRO },
              unlistedTokenBalances: { [options.account]: PRACTICE_INITIAL_UNLISTED_TOKEN },
            }),
          }
        : {
            mode: nodeMode,
            chainId: options.chainId ?? 8453,
            attestationSecret,
            ...(options.upstream !== undefined ? { upstream: options.upstream } : {}),
            ...(options.forkBlockNumber !== undefined ? { forkBlockNumber: options.forkBlockNumber } : {}),
          },
    ).pipe(Layer.provide(options.engineLayer))
  const vfsLayer = options.vfsLayer ?? VfsServiceMemory

  return Layer.mergeAll(
    platformLayer,
    ServiceRegistryMemory,
    walletLayer,
    ExplorerServiceMemory,
    vfsLayer,
    SyncServiceMemory,
    nodeLayer,
  )
}

export function makeWebHostLayers(
  account: EthAddress,
  engineLayer: Layer.Layer<ExecutionEngine, NodeReadError>,
  origin = "https://stack.tevm.sh",
): Layer.Layer<HostServices, NodeReadError> {
  return makeHostLayers({
    platform: {
      kind: "web",
      origin,
      supportsNativeKeychain: false,
      supportsNativeZevm: false,
    },
    account,
    engineLayer,
    nodeMode: "trusted_local",
    chainId: 8453,
    initialBalanceWei: 1_000_000_000_000_000_000n,
  })
}
