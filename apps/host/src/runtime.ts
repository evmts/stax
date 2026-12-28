import { Effect, Exit, Layer, Scope } from "effect"
import { simulationAmounts } from "./practice-math.ts"
import type { EthAddress, HexString, IntegrityHash } from "@stax/core"
import {
  decodeCalldataAuto,
  encodeCalldataAuto,
  devChainGenesis,
  extractWhatsAbi,
  StaxNode,
  type DecodedCalldataResult,
  type FullSimulationTrace,
  type SimulationOverrides,
  type WhatsAbiReport,
} from "@stax/node"
import { ExecutionEngineWeb } from "@stax/node/engine-web"
import { sealAndVerifyAppBundle, type CustomSwapConfig, type SealedJitAppResult } from "./jit.ts"
import { HostPlatform, makeWebHostLayers, type HostServices } from "./layers.ts"
import {
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  executePracticeSwap,
  mintLocalTestnetEth,
  readPracticePool,
  readPracticeQuote,
  resetLocalTestnet,
  runArbitraryTxSimulation,
  runPracticeSwapPreview,
  type LocalTestnetMutationResult,
  type PracticePoolState,
  type RealSwapExecution,
  type RealSwapPreview,
} from "./practice.ts"

export interface LazyHostRuntime {
  readonly origin: string
  readonly previewSwap: (
    amountWei: bigint,
    isTip: boolean,
    options?: { readonly slippageBps?: number; readonly overrides?: SimulationOverrides },
  ) => Promise<RealSwapPreview>
  readonly resimulateActivePreview: (options?: {
    readonly amountEth?: string
    readonly slippageBps?: number
    readonly calldata?: HexString
    readonly gasLimit?: string
    readonly fromBalanceEth?: string
    readonly blockNumber?: string
    readonly signatureHint?: string
  }) => Promise<{ readonly preview: RealSwapPreview; readonly isTip: boolean } | null>
  readonly simulateCustomTx: (input: {
    readonly to: EthAddress
    readonly calldata: HexString
    readonly valueEth: string
    readonly gasLimit?: string
    readonly signatureHint?: string
    readonly customBytecode?: HexString
    readonly fromBalanceEth?: string
    readonly blockNumber?: string
  }) => Promise<FullSimulationTrace>
  readonly decodeCalldata: (
    calldata: HexString,
    options?: { readonly signature?: string; readonly to?: EthAddress; readonly bytecode?: HexString },
  ) => DecodedCalldataResult
  readonly encodeCalldata: (
    signature: string,
    args: ReadonlyArray<unknown>,
  ) => { readonly selector: HexString; readonly calldata: HexString; readonly functionName: string }
  readonly inspectWhatsAbi: (targetOrBytecode: string) => WhatsAbiReport
  readonly signActivePreview: (trigger: "user" | "agent") => Promise<{
    readonly executed: RealSwapExecution
    readonly isTip: boolean
    readonly preview: RealSwapPreview
  } | null>
  readonly hasActivePreview: () => boolean
  /** Read-only local router quote. Never replaces the preview awaiting approval. */
  readonly quoteSwap: (amountWei: bigint) => Promise<bigint>
  /** Pool reserves, USDC balance, and nonce as the chain holds them now. */
  readonly readPool: () => Promise<PracticePoolState>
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
 * (`StaxNode`, `WalletService`, `VfsService`, `@tevm/voltaire` ABI/WhatsABI, `@stax/integrity`).
 * Speculatively prefetched after Second 0 paints so initial load stays lean and interactions stay instant.
 */
export async function createLazyHostRuntime(origin: string): Promise<LazyHostRuntime> {
  const scope = Scope.makeUnsafe()
  const hostServices = await Effect.runPromise(
    Layer.buildWithScope(makeWebHostLayers(PRACTICE_ACCOUNT, ExecutionEngineWeb, origin), scope),
  )
  const runHost = <A, E>(eff: Effect.Effect<A, E, HostServices>) =>
    Effect.runPromise(eff.pipe(Effect.provide(hostServices)))

  const platform = await runHost(HostPlatform)
  // Deployed runtime bytecode of every genesis contract, read from the node, for the
  // synchronous calldata decoder and WhatsABI inspector.
  const deployedCode = new Map<string, HexString>()
  await runHost(
    Effect.gen(function* () {
      const node = yield* StaxNode
      for (const address of Object.keys(devChainGenesis({ accounts: {} }))) {
        const { bytecode } = yield* node.getBytecode(address)
        if (bytecode.length > 2) deployedCode.set(address.toLowerCase(), bytecode)
      }
    }),
  )
  let activePreview: {
    readonly preview: RealSwapPreview
    readonly isTip: boolean
    readonly slippageBps: number
    readonly runNumber: number
  } | null = null
  let customSimRunCount = 0

  return {
    origin: platform.origin,
    async previewSwap(amountWei: bigint, isTip: boolean, options) {
      const target: EthAddress = isTip ? PRACTICE_TIP_CONTRACT : PRACTICE_SWAP_CONTRACT
      const slippageBps = options?.slippageBps ?? 50
      const preview = await runHost(
        runPracticeSwapPreview(amountWei, target, {
          slippageBps,
          runNumber: 1,
          ...(options?.overrides ? { overrides: options.overrides } : {}),
        }),
      )
      activePreview = { preview, isTip, slippageBps, runNumber: 1 }
      return preview
    },
    async resimulateActivePreview(options) {
      if (!activePreview) return null
      const previous = activePreview
      const nextRun = previous.runNumber + 1
      const { isTip } = previous
      const target: EthAddress = isTip ? PRACTICE_TIP_CONTRACT : PRACTICE_SWAP_CONTRACT
      const amounts = simulationAmounts(options?.amountEth, options?.fromBalanceEth, previous.preview.amountInWei)
      if ("error" in amounts) return Promise.reject(new Error(amounts.error))
      const nextWei = amounts.valueWei
      const slippageBps = options?.slippageBps ?? previous.slippageBps
      const overrides: SimulationOverrides = {
        valueWei: nextWei,
        ...(options?.calldata && options.calldata.trim().startsWith("0x")
          ? { calldata: options.calldata.trim() }
          : {}),
        ...(options?.gasLimit && /^\d+$/.test(options.gasLimit.trim())
          ? { gasLimit: BigInt(options.gasLimit.trim()) }
          : {}),
        ...(amounts.fromBalanceWei !== undefined ? { fromBalanceWei: amounts.fromBalanceWei } : {}),
        ...(options?.blockNumber && /^\d+$/.test(options.blockNumber.trim())
          ? { blockNumber: BigInt(options.blockNumber.trim()) }
          : {}),
        ...(options?.signatureHint ? { signatureHint: options.signatureHint } : {}),
      }
      const preview = await runHost(
        runPracticeSwapPreview(nextWei, target, {
          slippageBps,
          runNumber: nextRun,
          overrides,
        }),
      )
      if (activePreview !== previous) return null
      activePreview = { preview, isTip, slippageBps, runNumber: nextRun }
      return { preview, isTip }
    },
    async simulateCustomTx(input) {
      const amounts = simulationAmounts(input.valueEth, input.fromBalanceEth)
      if ("error" in amounts) return Promise.reject(new Error(amounts.error))
      const { valueWei, fromBalanceWei: fromBal } = amounts
      customSimRunCount += 1
      const gasLimit = input.gasLimit && /^\d+$/.test(input.gasLimit.trim()) ? BigInt(input.gasLimit.trim()) : undefined
      const blockNum = input.blockNumber && /^\d+$/.test(input.blockNumber.trim()) ? BigInt(input.blockNumber.trim()) : undefined
      const res = await runHost(
        runArbitraryTxSimulation({
          to: input.to,
          calldata: input.calldata || "0x",
          valueWei,
          ...(gasLimit !== undefined ? { gasLimit } : {}),
          runNumber: customSimRunCount,
          ...(input.signatureHint ? { signatureHint: input.signatureHint } : {}),
          ...(input.customBytecode ? { customBytecode: input.customBytecode } : {}),
          ...(fromBal !== undefined ? { fromBalanceWeiOverride: fromBal } : {}),
          ...(blockNum !== undefined ? { blockNumberOverride: blockNum } : {}),
        }),
      )
      return res.trace
    },
    decodeCalldata(calldata, options) {
      const targetAddr = options?.to?.toLowerCase()
      const bytecode = options?.bytecode ?? (targetAddr ? deployedCode.get(targetAddr) : undefined)
      return decodeCalldataAuto(calldata, {
        ...(options?.signature ? { signature: options.signature } : {}),
        ...(bytecode ? { bytecode } : {}),
      })
    },
    encodeCalldata(signature, args) {
      return encodeCalldataAuto(signature, args)
    },
    inspectWhatsAbi(targetOrBytecode) {
      const trimmed = targetOrBytecode.trim().toLowerCase()
      const bc = /^0x[0-9a-f]{40}$/.test(trimmed)
        ? deployedCode.get(trimmed) ?? "0x"
        : trimmed
      return extractWhatsAbi(bc)
    },
    async signActivePreview(trigger: "user" | "agent") {
      const current = activePreview
      if (!current) return null
      const executed = await runHost(executePracticeSwap(current.preview, trigger))
      if (activePreview === current) activePreview = null
      return { executed, isTip: current.isTip, preview: current.preview }
    },
    hasActivePreview: () => activePreview !== null,
    async quoteSwap(amountWei) {
      return runHost(readPracticeQuote(amountWei))
    },
    async readPool() {
      return runHost(readPracticePool())
    },
    async mintFaucet() {
      return runHost(mintLocalTestnetEth())
    },
    async resetTestnet() {
      const res = await runHost(resetLocalTestnet())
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
      await Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}
