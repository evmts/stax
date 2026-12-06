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
import { SEEDED_CONTRACT_BYTECODES, StaxNode, StaxNodeLayer } from "@stax/node"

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
  readonly initialBalanceWei?: bigint
  readonly attestationSecret?: string
  readonly walletLayer?: Layer.Layer<WalletService>
  readonly nodeLayer?: Layer.Layer<StaxNode>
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
 * Shares a per-session cryptographic HMAC attestation secret between `StaxNode` and `WalletService`
 * so every transaction approval cryptographically verifies the real local fork simulation receipt.
 */
export function makeHostLayers(options: HostLayersOptions): Layer.Layer<HostServices> {
  const attestationSecret = options.attestationSecret ?? generateSessionAttestationSecret()
  const platformLayer = Layer.succeed(HostPlatform, options.platform)
  const walletLayer = options.walletLayer ?? WalletServiceMemory(options.account, attestationSecret)
  const nodeLayer =
    options.nodeLayer ??
    StaxNodeLayer({
      mode: options.nodeMode ?? "trusted_fork",
      chainId: options.chainId ?? 8453,
      attestationSecret,
      initialAccounts: {
        ...Object.fromEntries(
          Object.entries(SEEDED_CONTRACT_BYTECODES).map(([addr, bytecode]) => [
            addr,
            { balanceWei: 0n, nonce: 1, bytecode },
          ]),
        ),
        [options.account]: {
          balanceWei: options.initialBalanceWei ?? 1_000_000_000_000_000_000n,
          nonce: 0,
        },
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
    initialBalanceWei: 1_000_000_000_000_000_000n,
  })
}
