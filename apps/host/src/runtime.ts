import { Effect, Layer, Scope } from "effect"
import type { EthAddress, IntegrityHash } from "@stax/core"
import { sealAndVerifyAppBundle, type CustomSwapConfig, type SealedJitAppResult } from "./jit.ts"
import { HostPlatform, makeWebHostLayers, type HostServices } from "./layers.ts"
import {
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  executePracticeSwap,
  mintLocalTestnetEth,
  resetLocalTestnet,
  runPracticeSwapPreview,
  type LocalTestnetMutationResult,
  type PracticePoolState,
  type RealSwapExecution,
  type RealSwapPreview,
} from "./practice.ts"

export interface LazyHostRuntime {
  readonly origin: string
  readonly previewSwap: (amountWei: bigint, isTip: boolean) => Promise<RealSwapPreview>
  readonly signActivePreview: (trigger: "user" | "agent") => Promise<{
    readonly executed: RealSwapExecution
    readonly isTip: boolean
    readonly preview: RealSwapPreview
  } | null>
  readonly hasActivePreview: () => boolean
  readonly mintFaucet: () => Promise<LocalTestnetMutationResult>
  readonly resetTestnet: () => Promise<LocalTestnetMutationResult>
  readonly sealApp: (options: {
    readonly slug: string
    readonly version?: string
    readonly config: CustomSwapConfig
    readonly expectedIntegrity?: IntegrityHash
  }) => Promise<SealedJitAppResult>
  readonly dispose: () => Promise<void>
}

/**
 * Code-split lazy runtime housing all heavy blockchain & crypto layers
 * (`StaxNode`, `WalletService`, `VfsService`, `@tevm/effect`, `voltaire-effect`, `@stax/integrity`).
 * Speculatively prefetched after Second 0 paints so initial load stays tiny and interactions stay instant.
 */
export async function createLazyHostRuntime(origin: string): Promise<LazyHostRuntime> {
  const scope = Scope.makeUnsafe()
  const hostServices = await Effect.runPromise(
    Layer.buildWithScope(makeWebHostLayers(PRACTICE_ACCOUNT, origin), scope),
  )
  const runHost = <A, E>(eff: Effect.Effect<A, E, HostServices>) =>
    Effect.runPromise(eff.pipe(Effect.provide(hostServices)))

  const platform = await runHost(HostPlatform)
  let pool: PracticePoolState = INITIAL_PRACTICE_POOL
  let activePreview: { readonly preview: RealSwapPreview; readonly isTip: boolean } | null = null

  return {
    origin: platform.origin,
    async previewSwap(amountWei: bigint, isTip: boolean) {
      const target: EthAddress = isTip ? PRACTICE_TIP_CONTRACT : PRACTICE_SWAP_CONTRACT
      const preview = await runHost(runPracticeSwapPreview(amountWei, pool, target))
      activePreview = { preview, isTip }
      return preview
    },
    async signActivePreview(trigger: "user" | "agent") {
      const current = activePreview
      if (!current) return null
      const executed = await runHost(executePracticeSwap(current.preview, pool, trigger))
      pool = executed.nextPool
      activePreview = null
      return { executed, isTip: current.isTip, preview: current.preview }
    },
    hasActivePreview: () => activePreview !== null,
    async mintFaucet() {
      return runHost(mintLocalTestnetEth())
    },
    async resetTestnet() {
      const res = await runHost(resetLocalTestnet())
      pool = INITIAL_PRACTICE_POOL
      activePreview = null
      return res
    },
    async sealApp(options) {
      return runHost(
        sealAndVerifyAppBundle({
          slug: options.slug,
          ...(options.version !== undefined ? { version: options.version } : {}),
          origin: platform.origin,
          config: options.config,
          ...(options.expectedIntegrity !== undefined
            ? { expectedIntegrity: options.expectedIntegrity }
            : {}),
        }),
      )
    },
    async dispose() {
      await Effect.runPromise(Scope.close(scope, undefined as never)).catch(() => {})
    },
  }
}
