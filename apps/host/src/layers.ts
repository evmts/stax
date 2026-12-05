import { Context, Layer } from "effect"
import type { EthAddress, NodeMode } from "@stax/core"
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
import { StaxNode, StaxNodeLayer } from "@stax/node"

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

export interface HostLayersOptions {
  readonly platform: HostPlatformInfo
  readonly account: EthAddress
  readonly nodeMode?: NodeMode
  readonly chainId?: number
  readonly walletLayer?: Layer.Layer<WalletService>
  readonly nodeLayer?: Layer.Layer<StaxNode>
  readonly vfsLayer?: Layer.Layer<VfsService>
}

/**
 * Pure DI boundary shared 100% between Web (`stack.tevm.sh`) and Electrobun (`apps/desktop`).
 * Swapping `walletLayer`, `nodeLayer`, `vfsLayer`, and `platform` changes runtime bindings
 * without touching a single line of Host UI or state-machine code.
 */
export function makeHostLayers(options: HostLayersOptions): Layer.Layer<HostServices> {
  const platformLayer = Layer.succeed(HostPlatform, options.platform)
  const walletLayer = options.walletLayer ?? WalletServiceMemory(options.account)
  const nodeLayer =
    options.nodeLayer ??
    StaxNodeLayer({
      mode: options.nodeMode ?? "trusted_fork",
      chainId: options.chainId ?? 8453,
      initialAccounts: {
        [options.account]: { balanceWei: 10_000_000_000_000_000_000n, nonce: 0 },
      },
    })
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

export function makeWebHostLayers(account: EthAddress, origin = "https://stack.tevm.sh"): Layer.Layer<HostServices> {
  return makeHostLayers({
    platform: {
      kind: "web",
      origin,
      supportsNativeKeychain: false,
      supportsNativeZevm: false,
    },
    account,
    nodeMode: "trusted_fork",
    chainId: 8453,
  })
}
