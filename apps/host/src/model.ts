import { Schema } from "effect"
import { UiSchema } from "@effect/ui"
import { generateCustomSwapSource, sanitizeAppSlug } from "./jit-helpers.ts"
import {
  INITIAL_PRACTICE_POOL,
  formatMicroToUsdc,
  formatWeiToEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
} from "./practice-math.ts"

export const TOAST_THRESHOLD_MS = 300
export const RISK_ARM_DELAY_MS = 600

export const PaperThemeTokens = {
  light: {
    bg: "#f7f4ee",
    ink: "#0d1514",
    accent: "#0f766e",
  },
  dark: {
    bg: "#0d1514",
    ink: "#f7f4ee",
    accent: "#45c4b2",
  },
  fonts: {
    sans: "Inter",
    mono: "IBM Plex Mono",
  },
  toastThresholdMs: TOAST_THRESHOLD_MS,
} as const

export const HostModeSchema = Schema.Literals(["normal", "creator"])
export type HostMode = typeof HostModeSchema.Type

export const NetworkModeSchema = Schema.Literals(["local-testnet", "base"])
export type NetworkMode = typeof NetworkModeSchema.Type

export const ThemeModeSchema = Schema.Literals(["paper-light", "paper-dark"])
export type ThemeMode = typeof ThemeModeSchema.Type

export const IntegrityStatusSchema = Schema.Literals(["idle", "verified", "blocked"])
export type IntegrityStatus = typeof IntegrityStatusSchema.Type

export const FirstRunStepSchema = Schema.Literals([
  "fresh",
  "asked-swap",
  "opened",
  "swapped",
  "saved",
  "shared",
  "refused",
  "done",
])
export type FirstRunStep = typeof FirstRunStepSchema.Type

export const McpClientSchema = Schema.Literals(["claude", "codex", "antigravity", "cli"])
export type McpClient = typeof McpClientSchema.Type

export const SwapVariantSchema = Schema.Literals(["published", "custom-jit"])
export type SwapVariant = typeof SwapVariantSchema.Type

export const EmbeddedFrameSchema = Schema.Struct({
  id: Schema.String,
  mountKey: Schema.String,
  kind: Schema.Literals([
    "app",
    "custom-swap",
    "explorer",
    "simulator",
    "wallet-sim",
    "greenfield",
    "mcp",
    "tip-jar",
    "activity",
    "settings",
  ]),
  title: Schema.String,
  uri: Schema.String,
  collapsed: Schema.optional(Schema.Boolean),
  lastSummary: Schema.optional(Schema.String),
  verifiedFromChain: Schema.optional(Schema.Boolean),
  versionLabel: Schema.optional(Schema.String),
  proofOpen: Schema.optional(Schema.Boolean),
  manifestDigest: Schema.optional(Schema.String),
  shareUrl: Schema.optional(Schema.String),
  staxUri: Schema.optional(Schema.String),
  savedSlug: Schema.optional(Schema.String),
  isShared: Schema.optional(Schema.Boolean),
  sourceOpen: Schema.optional(Schema.Boolean),
})
export type EmbeddedFrame = typeof EmbeddedFrameSchema.Type

export const SavedCustomAppSchema = Schema.Struct({
  slug: Schema.String,
  version: Schema.String,
  slippageBps: Schema.Number,
  defaultAmountEth: Schema.String,
  manifestDigest: Schema.String,
  staxUri: Schema.String,
  shareUrl: Schema.String,
  vfsPath: Schema.String,
  shared: Schema.Boolean,
})
export type SavedCustomApp = typeof SavedCustomAppSchema.Type

export const ChatEntrySchema = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant", "system", "agent"]),
  text: Schema.String,
  tone: Schema.optional(Schema.Literals(["plain", "danger"])),
  agentName: Schema.optional(Schema.String),
  cardFrameId: Schema.optional(Schema.String),
  detailsText: Schema.optional(Schema.String),
  matchedPreview: Schema.optional(Schema.Boolean),
  offerSwapChoice: Schema.optional(Schema.Boolean),
  shareUrl: Schema.optional(Schema.String),
  staxUri: Schema.optional(Schema.String),
})
export type ChatEntry = typeof ChatEntrySchema.Type

export interface DecodedAbiParamModel {
  readonly name: string
  readonly type: string
  readonly value: string
  readonly display?: string
}

export interface DecodedCalldataModel {
  readonly selector: string
  readonly functionName: string
  readonly signature: string
  readonly abiSource: "known-abi" | "user-signature" | "whatsabi-bytecode" | "raw-words"
  readonly params: ReadonlyArray<DecodedAbiParamModel>
  readonly rawCalldata: string
}

export interface WhatsAbiReportModel {
  readonly bytecodeBytes: number
  readonly selectorCount: number
  readonly eventCount: number
  readonly hasSstore: boolean
  readonly hasSload: boolean
  readonly selectors: ReadonlyArray<{
    readonly selector: string
    readonly signature: string | null
    readonly functionName: string | null
    readonly stateMutability: string
    readonly payable: boolean
  }>
  readonly events: ReadonlyArray<{
    readonly topic0: string
    readonly signature: string | null
    readonly eventName: string | null
  }>
  readonly source: "voltaire-whatsabi"
}

export interface TraceTokenChangeModel {
  readonly account: string
  readonly accountLabel: string
  readonly tokenAddress: string
  readonly symbol: string
  readonly name: string
  readonly decimals: number
  readonly standard: "native" | "erc20" | "erc721" | "erc1155"
  readonly verified: boolean
  readonly tokenLists: ReadonlyArray<string>
  readonly riskFlags: ReadonlyArray<string>
  readonly beforeRaw: string
  readonly afterRaw: string
  readonly deltaRaw: string
  readonly deltaFormatted: string
  readonly direction: "in" | "out"
  /** False when only the delta is known, not the balance before and after. */
  readonly balanceKnown?: boolean
}

export interface TraceStorageDiffModel {
  readonly contractAddress: string
  readonly contractName: string
  readonly slot: string
  readonly slotLabel: string
  readonly slotDerivation?: string
  readonly before: string
  readonly after: string
  readonly decodedBefore: string
  readonly decodedAfter: string
  readonly frameId?: string
}

export interface TraceLogModel {
  readonly address: string
  readonly contractName: string
  readonly topic0: string
  readonly eventName: string
  readonly signature: string
  readonly topics: ReadonlyArray<string>
  readonly args: ReadonlyArray<{
    readonly name: string
    readonly value: string
    readonly display?: string
  }>
  readonly frameId?: string
}

export interface TraceCallFrameModel {
  readonly id: string
  readonly depth: number
  readonly callType: "CALL" | "STATICCALL" | "DELEGATECALL" | "CALLCODE" | "CREATE" | "CREATE2" | "SELFDESTRUCT"
  readonly contractAddress: string
  readonly contractName: string
  readonly contractShort?: string
  readonly functionName: string
  readonly selector?: string
  readonly argsPreview: string
  readonly valueEth?: string
  readonly gasUsed: number
  readonly gasSelf?: number
  readonly gasStart?: number
  readonly gasSharePct: number
  readonly succeeded: boolean
  readonly revertReason?: string
  readonly returnData?: string
  readonly sstoreCount: number
  readonly logCount: number
}

export interface TraceSuggestedFixModel {
  readonly label: string
  readonly kind: "gas" | "balance" | "block"
  readonly value: string
}

export interface FullSimulationTraceModel {
  readonly runNumber: number
  readonly receiptId: string
  readonly txDigest: string
  readonly envelopeDigest: string
  readonly blockNumber: string
  readonly blockHash: string
  readonly chainId: number
  readonly succeeded: boolean
  readonly revertReason?: string
  readonly suggestedFix?: TraceSuggestedFixModel
  readonly gasUsed: string
  readonly gasLimit: string
  readonly gasUsedNum: number
  readonly gasLimitNum: number
  readonly gasCostEth?: string
  readonly from: string
  readonly fromLabel: string
  readonly senderNonce?: number
  readonly to: string
  readonly toLabel: string
  readonly toSymbol?: string
  readonly toVerified: boolean
  readonly toProtocol: string
  readonly valueWei: string
  readonly valueEth: string
  readonly decodedCall: DecodedCalldataModel
  readonly whatsAbi: WhatsAbiReportModel
  readonly callTrace: ReadonlyArray<TraceCallFrameModel>
  readonly tokenChanges: ReadonlyArray<TraceTokenChangeModel>
  readonly storageDiffs: ReadonlyArray<TraceStorageDiffModel>
  readonly logs: ReadonlyArray<TraceLogModel>
  readonly warnings: ReadonlyArray<string>
}

const isRecord = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null

export const DecodedCalldataSchema = Schema.declare<DecodedCalldataModel>(
  (u): u is DecodedCalldataModel => isRecord(u) && typeof u.selector === "string",
)

export const WhatsAbiReportSchema = Schema.declare<WhatsAbiReportModel>(
  (u): u is WhatsAbiReportModel => isRecord(u) && typeof u.bytecodeBytes === "number",
)

export const FullSimulationTraceSchema = Schema.declare<FullSimulationTraceModel>(
  (u): u is FullSimulationTraceModel => isRecord(u) && typeof u.receiptId === "string",
)

export const TraceTabSchema = Schema.Literals(["trace", "tokens", "storage", "calldata", "logs", "whatsabi"])
export type TraceTab = typeof TraceTabSchema.Type

export const PendingSimulationSchema = Schema.Struct({
  receiptId: Schema.String,
  to: Schema.String,
  valueEth: Schema.String,
  gasUsed: Schema.String,
  succeeded: Schema.Boolean,
  funds: Schema.optional(Schema.Literals(["practice", "real"])),
  kind: Schema.optional(Schema.Literals(["swap", "risky-approval", "tip", "publish"])),
  payLabel: Schema.optional(Schema.String),
  receiveLabel: Schema.optional(Schema.String),
  feeLabel: Schema.optional(Schema.String),
  warningText: Schema.optional(Schema.String),
  provenanceLine: Schema.optional(Schema.String),
  envelopeDigest: Schema.optional(Schema.String),
  blockHash: Schema.optional(Schema.String),
  armedAtMs: Schema.optional(Schema.Number),
  trace: Schema.optional(FullSimulationTraceSchema),
  traceOpen: Schema.optional(Schema.Boolean),
  traceTab: Schema.optional(TraceTabSchema),
  resimValueDraft: Schema.optional(Schema.String),
  resimGasDraft: Schema.optional(Schema.String),
  resimBalanceDraft: Schema.optional(Schema.String),
  resimBlockDraft: Schema.optional(Schema.String),
  resimCalldataDraft: Schema.optional(Schema.String),
})
export type PendingSimulation = typeof PendingSimulationSchema.Type

export const SimulatorWorkbenchSchema = Schema.Struct({
  preset: Schema.String,
  to: Schema.String,
  valueEth: Schema.String,
  gasLimit: Schema.String,
  fromBalanceEth: Schema.String,
  blockNumber: Schema.String,
  calldata: Schema.String,
  signature: Schema.String,
  argsJson: Schema.String,
  bytecodeInput: Schema.String,
  activeTab: TraceTabSchema,
  overridesOpen: Schema.Boolean,
  composerOpen: Schema.Boolean,
  abiStudioOpen: Schema.Boolean,
  rawMode: Schema.Boolean,
  showDiffGhosts: Schema.Boolean,
  activeWhatIf: Schema.String,
  selectedFrameId: Schema.String,
  expandedFrameId: Schema.String,
  copiedTag: Schema.String,
  trace: Schema.NullOr(FullSimulationTraceSchema),
  previousTrace: Schema.NullOr(FullSimulationTraceSchema),
  decodedPreview: Schema.NullOr(DecodedCalldataSchema),
  whatsAbiPreview: Schema.NullOr(WhatsAbiReportSchema),
  errorText: Schema.String,
})
export type SimulatorWorkbench = typeof SimulatorWorkbenchSchema.Type

export const GreenfieldStatusSchema = Schema.Struct({
  appName: Schema.String,
  phase: Schema.Literals(["idle", "planning", "sealing", "verified"]),
  completedSteps: Schema.Number,
  totalSteps: Schema.Number,
})
export type GreenfieldStatus = typeof GreenfieldStatusSchema.Type

export const ActivityEntrySchema = Schema.Struct({
  txDigest: Schema.String,
  receiptId: Schema.String,
  summary: Schema.String,
  matchedPreview: Schema.Boolean,
  gasUsed: Schema.String,
  envelopeDigest: Schema.String,
  replayed: Schema.Boolean,
})
export type ActivityEntry = typeof ActivityEntrySchema.Type

export const ComposerSheetModeSchema = Schema.Literals(["none", "save-app", "share-app", "network", "agent"])
export type ComposerSheetMode = typeof ComposerSheetModeSchema.Type

export const HostModelSchema = Schema.Struct({
  mode: HostModeSchema,
  network: NetworkModeSchema,
  theme: ThemeModeSchema,
  firstRun: FirstRunStepSchema,
  addressBar: Schema.String,
  integrityStatus: IntegrityStatusSchema,
  verifiedDigest: Schema.String,
  integrityBlockReason: Schema.String,
  explorerHeadBlock: Schema.String,
  walletActive: Schema.Boolean,
  walletLabel: Schema.String,
  ethBalanceWeiStr: Schema.String,
  usdcBalanceMicroStr: Schema.String,
  poolEthReserveWeiStr: Schema.String,
  poolUsdcReserveMicroStr: Schema.String,
  swapAmountEth: Schema.String,
  customSlippageBps: Schema.Number,
  customAppNameDraft: Schema.String,
  customAppSavedSlug: Schema.String,
  customAppShared: Schema.Boolean,
  customAppShareCopied: Schema.Boolean,
  composerSheet: ComposerSheetModeSchema,
  savedApps: Schema.Array(SavedCustomAppSchema),
  tipAmountEth: Schema.String,
  tipTotalEthWeiStr: Schema.String,
  walletDrawerOpen: Schema.Boolean,
  pendingSimulation: Schema.NullOr(PendingSimulationSchema),
  lastApprovedReceiptId: Schema.String,
  frames: Schema.Array(EmbeddedFrameSchema),
  maximizedFrameId: Schema.NullOr(Schema.String),
  stageRailOpen: Schema.Boolean,
  chat: Schema.Array(ChatEntrySchema),
  creatorChat: Schema.Array(ChatEntrySchema),
  activity: Schema.Array(ActivityEntrySchema),
  composerDraft: Schema.String,
  commandPaletteOpen: Schema.Boolean,
  commandQuery: Schema.String,
  commandIndex: Schema.Number,
  mcpSheetOpen: Schema.Boolean,
  mcpEndpoint: Schema.String,
  mcpClient: McpClientSchema,
  mcpCopied: Schema.Boolean,
  agentBridgeAvailable: Schema.Boolean,
  agentBridgeMode: Schema.Literals(["none", "local-cli", "mcp"]),
  detectedClis: Schema.Array(Schema.String),
  agentConnected: Schema.Boolean,
  agentName: Schema.String,
  agentTyping: Schema.Boolean,
  agentStreamingId: Schema.String,
  agentStreamingText: Schema.String,
  simulator: SimulatorWorkbenchSchema,
  projectName: Schema.String,
  greenfield: GreenfieldStatusSchema,
  toastMessage: Schema.String,
  lastPolicyError: Schema.String,
  nowMs: Schema.Number,
})
export type HostModel = typeof HostModelSchema.Type

export const SLASH_COMMANDS = [
  { command: "/connect", description: "Chat with Claude Code, Codex, or MCP" },
  { command: "/simulate", description: "Trace calls, storage diffs, and WhatsABI" },
  { command: "/abi", description: "Encode/decode ABI and inspect WhatsABI" },
  { command: "/swap", description: "Swap ETH for USDC (install or custom)" },
  { command: "/testnet", description: "Faucet +1 ETH, reset, or switch network" },
  { command: "/faucet", description: "Mint +1 test ETH on your local testnet" },
  { command: "/reset", description: "Reset local testnet to a fresh 1 ETH" },
  { command: "/build", description: "Connect your coding agent to build apps" },
  { command: "/new tip-jar", description: "Build a custom tip jar on local testnet" },
  { command: "/activity", description: "Transactions from this session" },
  { command: "/refuse", description: "Preview a risky permission to refuse" },
  { command: "/browser", description: "Return to the browser conversation" },
  { command: "/theme", description: "Switch between Paper and Night" },
  { command: "/about", description: "Version, security model, and audit" },
] as const

export const HostEvent = UiSchema.TaggedEnum({
  RequestedSwapPreview: {
    amountEth: Schema.String,
    isTip: Schema.Boolean,
    network: NetworkModeSchema,
    slippageBps: Schema.Number,
  },
  RequestedResimulateActivePreview: {
    amountEth: Schema.String,
    slippageBps: Schema.Number,
    gasLimit: Schema.String,
    fromBalanceEth: Schema.String,
    blockNumber: Schema.String,
    calldata: Schema.String,
    network: NetworkModeSchema,
  },
  RequestedRunSimulator: {
    to: Schema.String,
    calldata: Schema.String,
    valueEth: Schema.String,
    gasLimit: Schema.String,
    fromBalanceEth: Schema.String,
    blockNumber: Schema.String,
    signatureHint: Schema.String,
    customBytecode: Schema.String,
  },
  RequestedEncodeAbi: {
    signature: Schema.String,
    argsJson: Schema.String,
  },
  RequestedDecodeAbi: {
    calldata: Schema.String,
    signature: Schema.String,
    to: Schema.String,
    bytecode: Schema.String,
  },
  RequestedWhatsAbiExtract: {
    targetOrBytecode: Schema.String,
  },
  RequestedConnectAgent: {
    client: McpClientSchema,
    mode: Schema.Literals(["local-cli", "mcp"]),
  },
  RequestedDisconnectAgent: {},
  RequestedStopAgent: {},
  RequestedSendAgentMessage: {
    text: Schema.String,
  },
  RequestedSignActivePreview: { trigger: Schema.Literals(["user", "agent"]) },
  RequestedInstallPublishedSwap: {},
  RequestedSaveCustomApp: {
    slug: Schema.String,
    slippageBps: Schema.Number,
    defaultAmountEth: Schema.String,
    makeShareable: Schema.Boolean,
  },
  RequestedTestnetFaucet: {},
  RequestedTestnetReset: {},
  RequestedCopyText: {
    text: Schema.String,
    kind: Schema.Literals(["mcp", "share", "sim"]),
    tag: Schema.optional(Schema.String),
  },
  RequestedHostReverify: {},
})

export type HostEventMessage = typeof HostEvent.Type

export const HostMsg = UiSchema.TaggedEnum({
  SetMode: { mode: HostModeSchema },
  ToggleTheme: {},
  NavigateStaxUri: { uri: Schema.String },
  IntegrityVerified: { uri: Schema.String, digest: Schema.String },
  IntegrityBlocked: { uri: Schema.String, reason: Schema.String },
  AskToSwap: { promptText: Schema.optional(Schema.String) },
  StartPractice: {},
  RequestInstallPublishedSwap: {},
  PublishedSwapInstalled: {
    manifestDigest: Schema.String,
    staxUri: Schema.String,
    verifiedFiles: Schema.Number,
  },
  BuildCustomSwapJit: {},
  SetCustomSlippageBps: { bps: Schema.Number },
  ToggleCustomSource: { frameId: Schema.String },
  OpenSaveAppSheet: {},
  OpenShareAppSheet: {},
  OpenNetworkSheet: {},
  SetNetwork: { network: NetworkModeSchema },
  RequestTestnetFaucet: {},
  TestnetFaucetApplied: { nextEthWeiStr: Schema.String, blockNumber: Schema.String },
  RequestTestnetReset: {},
  TestnetResetApplied: { nextEthWeiStr: Schema.String, blockNumber: Schema.String },
  UpdateCustomAppNameDraft: { value: Schema.String },
  SubmitSaveCustomApp: { makeShareable: Schema.optional(Schema.Boolean) },
  CustomAppSealed: {
    slug: Schema.String,
    version: Schema.String,
    manifestDigest: Schema.String,
    staxUri: Schema.String,
    shareUrl: Schema.String,
    vfsPath: Schema.String,
    shared: Schema.Boolean,
  },
  OpenSavedApp: { slug: Schema.String },
  OpenVerifiedSharedApp: {
    slug: Schema.String,
    version: Schema.String,
    slippageBps: Schema.Number,
    defaultAmountEth: Schema.String,
    manifestDigest: Schema.String,
    staxUri: Schema.String,
    shareUrl: Schema.String,
    vfsPath: Schema.String,
  },
  RequestCopyShareLink: { shareUrl: Schema.String },
  MarkShareCopied: {},
  UpdateSwapInput: { amountEth: Schema.String },
  UpdateTipInput: { amountEth: Schema.String },
  RequestSwapPreview: { isTip: Schema.optional(Schema.Boolean) },
  RequestSignActivePreview: { trigger: Schema.Literals(["user", "agent"]) },
  RequestCopyMcp: {},
  RequestHostReverify: {},
  OpenWalletDrawer: { simulation: PendingSimulationSchema },
  ToggleApprovalTrace: {},
  SelectApprovalTraceTab: { tab: TraceTabSchema },
  UpdateResimDraft: {
    field: Schema.Literals(["value", "gas", "balance", "block", "calldata"]),
    value: Schema.String,
  },
  RequestResimulateActivePreview: {},
  OpenTraceInSimulator: {},
  OpenSimulatorWorkbench: { preset: Schema.optional(Schema.String) },
  SelectSimulatorPreset: { preset: Schema.String },
  UpdateSimulatorField: {
    field: Schema.Literals([
      "to",
      "valueEth",
      "gasLimit",
      "fromBalanceEth",
      "blockNumber",
      "calldata",
      "signature",
      "argsJson",
      "bytecodeInput",
    ]),
    value: Schema.String,
  },
  SelectSimulatorTab: { tab: TraceTabSchema },
  SimUi: { op: Schema.String, arg: Schema.optional(Schema.String) },
  ApplyRevertFix: {},
  AskAgentAboutTrace: {},
  SendQuickAgentPrompt: { text: Schema.String },
  ApplySimulatorWhatIf: {
    kind: Schema.Literals(["oog", "whale-5x", "fund-10eth", "next-block", "reset"]),
  },
  UseWhatsAbiSelectorInEncoder: { signature: Schema.String, selector: Schema.String },
  RequestCopySimText: { value: Schema.String, tag: Schema.String },
  MarkSimCopied: { tag: Schema.String },
  SimulatorViewLoaded: {},
  RequestRunSimulator: {},
  SimulatorTraceReceived: { trace: FullSimulationTraceSchema },
  RequestEncodeAbi: {},
  AbiEncodedResult: { calldata: Schema.String, selector: Schema.String, functionName: Schema.String },
  RequestDecodeAbi: {},
  AbiDecodedResult: { decoded: DecodedCalldataSchema },
  RequestWhatsAbiExtract: {},
  WhatsAbiResultReceived: { report: WhatsAbiReportSchema },
  SimulatorError: { message: Schema.String },
  OpenAgentSheet: {},
  BridgeDetected: {
    available: Schema.Boolean,
    detectedClis: Schema.Array(Schema.String),
    mcpEndpoint: Schema.optional(Schema.String),
  },
  AgentStatusUpdated: {
    connected: Schema.Boolean,
    agentName: Schema.String,
    mode: Schema.Literals(["none", "local-cli", "mcp"]),
  },
  AgentTypingUpdated: { typing: Schema.Boolean, agentName: Schema.optional(Schema.String) },
  AgentStreamDelta: { messageId: Schema.String, delta: Schema.String, agentName: Schema.String },
  AgentMessageReceived: {
    id: Schema.String,
    text: Schema.String,
    agentName: Schema.String,
  },
  RequestConnectAgent: {
    client: McpClientSchema,
    mode: Schema.Literals(["local-cli", "mcp"]),
  },
  RequestDisconnectAgent: {},
  RequestStopAgent: {},
  ShowRiskyApprovalBeat: { nowMs: Schema.Number },
  RequestPublishReview: { nowMs: Schema.Number },
  CancelWalletTx: {},
  ApproveWalletTx: {
    trigger: Schema.Literals(["user", "agent"]),
    nowMs: Schema.optional(Schema.Number),
    forceChord: Schema.optional(Schema.Boolean),
  },
  RecordSwapSettlement: {
    receiptId: Schema.String,
    txDigest: Schema.String,
    envelopeDigest: Schema.String,
    gasUsed: Schema.String,
    ethDisplay: Schema.String,
    usdcDisplay: Schema.String,
    matchedPreview: Schema.Boolean,
    nextEthWeiStr: Schema.String,
    nextUsdcMicroStr: Schema.String,
    nextPoolEthWeiStr: Schema.String,
    nextPoolUsdcMicroStr: Schema.String,
    isTip: Schema.optional(Schema.Boolean),
    tipAddedWeiStr: Schema.optional(Schema.String),
    blockNumber: Schema.optional(Schema.String),
  },
  ReplayActivityTx: { index: Schema.Number },
  SelectMcpClient: { client: McpClientSchema },
  MarkMcpCopied: {},
  CreateLocalTipJar: {},
  OpenFrame: { frame: EmbeddedFrameSchema },
  ToggleFrameCollapsed: { frameId: Schema.String },
  ToggleFrameProof: { frameId: Schema.String },
  MaximizeFrame: { frameId: Schema.String, trigger: Schema.Literals(["user", "agent"]) },
  MinimizeFrame: { trigger: Schema.Literals(["user", "agent"]) },
  ToggleStageRail: {},
  AppendChat: { entry: ChatEntrySchema },
  UpdateComposerDraft: { value: Schema.String },
  MoveCommandIndex: { delta: Schema.Number },
  SubmitComposer: {},
  ExecuteSlashCommand: { command: Schema.String },
  SetCommandPalette: { open: Schema.Boolean, query: Schema.String },
  ToggleMcpSheet: { open: Schema.Boolean },
  UpdateGreenfield: { status: GreenfieldStatusSchema },
  ShowToastIfSlow: { elapsedMs: Schema.Number, message: Schema.String },
  DismissToast: {},
  DismissOverlay: {},
})

export type HostMessage = typeof HostMsg.Type

export interface Recommendation {
  readonly leadText: string
  readonly buttonLabel: string
  readonly command: string
  readonly kind: "ask-swap" | "save" | "share" | "risk" | "build"
}

export function deriveRecommendation(model: HostModel): Recommendation | null {
  if (model.integrityStatus === "blocked") return null
  if (model.composerSheet !== "none" || model.walletDrawerOpen) return null
  if (model.agentTyping) return null
  if (model.mode === "normal") {
    if (model.chat.at(-1)?.role === "agent") return null
    if (model.firstRun === "fresh") {
      if (model.chat.length > 0) return null
      return {
        leadText: "Try a swap on your local testnet.",
        buttonLabel: "Ask to swap",
        command: "/swap",
        kind: "ask-swap",
      }
    }
    const hasCustom = model.frames.some((f) => f.id === "custom-swap-main")
    if (model.firstRun === "swapped" && hasCustom && !model.customAppSavedSlug) {
      return {
        leadText: "Want to keep this custom swap app?",
        buttonLabel: "Save app",
        command: "/save",
        kind: "save",
      }
    }
    if (model.firstRun === "saved" && model.customAppSavedSlug && !model.customAppShared) {
      return {
        leadText: `Saved "${model.customAppSavedSlug}" locally. Want to share it?`,
        buttonLabel: "Make shareable",
        command: "/share",
        kind: "share",
      }
    }
    if (model.firstRun === "swapped" || model.firstRun === "shared") {
      return {
        leadText: "Now see a transaction you should refuse.",
        buttonLabel: "Show me",
        command: "/refuse",
        kind: "risk",
      }
    }
    if (model.firstRun === "refused" && !model.agentConnected) {
      return {
        leadText: "Your own coding agent can build apps here too.",
        buttonLabel: "Connect an agent",
        command: "/build",
        kind: "build",
      }
    }
    return null
  }
  return null
}

export type ResolvedInput =
  | { readonly kind: "empty" }
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "stax_uri"; readonly uri: string }
  | { readonly kind: "address"; readonly address: string }
  | { readonly kind: "tx_hash"; readonly hash: string }
  | { readonly kind: "swap_intent"; readonly text: string; readonly amountEth?: string }
  | { readonly kind: "freeform"; readonly text: string }

export function resolveInput(raw: string): ResolvedInput {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: "empty" }
  if (trimmed.startsWith("/")) return { kind: "command", command: trimmed }
  if (trimmed.startsWith("stax://") || trimmed === "swap.stax.eth" || trimmed === "tip-jar") {
    return { kind: "stax_uri", uri: trimmed }
  }
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return { kind: "tx_hash", hash: trimmed }
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return { kind: "address", address: trimmed }
  const swapMatch = /\bswap\b/i.test(trimmed)
  if (swapMatch) {
    const numMatch = trimmed.match(/(\d+(?:\.\d+)?)\s*eth/i)
    return numMatch?.[1]
      ? { kind: "swap_intent", text: trimmed, amountEth: numMatch[1] }
      : { kind: "swap_intent", text: trimmed }
  }
  return { kind: "freeform", text: trimmed }
}

export function getFilteredCommands(query: string, savedApps: ReadonlyArray<SavedCustomApp> = []) {
  const dynamicSaved = savedApps.map((app) => ({
    command: `/open ${app.slug}`,
    description: app.shared ? `Open your shareable app (${app.slug})` : `Open your saved app (${app.slug})`,
  }))
  const all = [...dynamicSaved, ...SLASH_COMMANDS]
  const q = query.trim().toLowerCase()
  if (!q || q === "/") return all
  return all.filter(
    (c) => c.command.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
  )
}

export function computeLiveSwapQuoteDisplay(model: HostModel): string {
  const wei = parseEthToWei(model.swapAmountEth)
  if (!wei) return "0.00"
  const out = quoteEthForUsdcMicro(wei, {
    ethReserveWei: BigInt(model.poolEthReserveWeiStr),
    usdcReserveMicro: BigInt(model.poolUsdcReserveMicroStr),
    userUsdcMicro: BigInt(model.usdcBalanceMicroStr),
    nonce: model.activity.length,
  })
  return formatMicroToUsdc(out)
}

export function computeMinReceivedUsdcDisplay(model: HostModel): string {
  const wei = parseEthToWei(model.swapAmountEth)
  if (!wei) return "0.00"
  const out = quoteEthForUsdcMicro(wei, {
    ethReserveWei: BigInt(model.poolEthReserveWeiStr),
    usdcReserveMicro: BigInt(model.poolUsdcReserveMicroStr),
    userUsdcMicro: BigInt(model.usdcBalanceMicroStr),
    nonce: model.activity.length,
  })
  const minOut = (out * BigInt(10_000 - model.customSlippageBps)) / 10_000n
  return formatMicroToUsdc(minOut)
}

export function getCustomSwapSourcePreview(model: HostModel): string {
  return generateCustomSwapSource(model.customAppSavedSlug || "custom-swap", {
    slippageBps: model.customSlippageBps,
    quickPresets: ["0.05", "0.1", "0.25"],
    defaultAmountEth: model.swapAmountEth || "0.1",
  })
}

export function formatMcpCommand(client: McpClient, endpoint: string): string {
  switch (client) {
    case "claude":
      return `claude mcp add stax --transport http ${endpoint}`
    case "codex":
      return `codex mcp add stax --url ${endpoint}`
    case "antigravity":
      return `agy mcp add stax ${endpoint}`
    case "cli":
      return `curl -sS -X POST -H 'content-type: application/json' -d '${MCP_TOOLS_LIST_REQUEST}' ${shellQuote(endpoint)}`
  }
}

/** The JSON-RPC request the CLI tab sends. Every Stax MCP endpoint answers it with the `run` tool. */
export const MCP_TOOLS_LIST_REQUEST = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

/** Quotes one argument for a POSIX shell, so an endpoint with `&` or `?` stays one argument. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function makeSimulatorPreset(preset: string): SimulatorWorkbench {
  const baseFlags = {
    overridesOpen: false,
    composerOpen: false,
    abiStudioOpen: false,
    rawMode: false,
    showDiffGhosts: true,
    activeWhatIf: "",
    selectedFrameId: "call-0",
    expandedFrameId: "",
    copiedTag: "",
    trace: null,
    previousTrace: null,
    decodedPreview: null,
    whatsAbiPreview: null,
    errorText: "",
  }
  if (preset === "risky-approve") {
    return {
      preset: "risky-approve",
      to: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      valueEth: "0",
      gasLimit: "65000",
      fromBalanceEth: "",
      blockNumber: "",
      calldata:
        "0x095ea7b30000000000000000000000003f91a04c8b201e77d41c92a1e8f0043b9a2c0000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      signature: "function approve(address spender, uint256 amount) returns (bool)",
      argsJson: '["0x3f91a04c8b201e77d41c92a1e8f0043b9a2c0000", "MAX_UINT256"]',
      bytecodeInput: "",
      activeTab: "storage",
      ...baseFlags,
    }
  }
  if (preset === "usdc-transfer") {
    return {
      preset: "usdc-transfer",
      to: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      valueEth: "0",
      gasLimit: "65000",
      fromBalanceEth: "",
      blockNumber: "",
      calldata:
        "0xa9059cbb0000000000000000000000008a3e000000000000000000000000000000004f910000000000000000000000000000000000000000000000000000000005f5e100",
      signature: "function transfer(address to, uint256 amount) returns (bool)",
      argsJson: '["0x8a3e000000000000000000000000000000004f91", "100000000"]',
      bytecodeInput: "",
      activeTab: "tokens",
      ...baseFlags,
    }
  }
  if (preset === "unverified-token") {
    return {
      preset: "unverified-token",
      to: "0xdead00000000000000000000000000000000babe",
      valueEth: "0",
      gasLimit: "85000",
      fromBalanceEth: "",
      blockNumber: "",
      calldata:
        "0xa9059cbb00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c80000000000000000000000000000000000000000000000000de0b6b3a7640000",
      signature: "function transfer(address to, uint256 amount) returns (bool)",
      argsJson: '["0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "1000000000000000000"]',
      bytecodeInput: "",
      activeTab: "whatsabi",
      ...baseFlags,
    }
  }
  if (preset === "weth-deposit") {
    return {
      preset: "weth-deposit",
      to: "0x4200000000000000000000000000000000000006",
      valueEth: "0.25",
      gasLimit: "55000",
      fromBalanceEth: "",
      blockNumber: "",
      calldata: "0xd0e30db0",
      signature: "function deposit() payable",
      argsJson: "[]",
      bytecodeInput: "",
      activeTab: "trace",
      ...baseFlags,
    }
  }
  // Default: Uniswap V3 SwapRouter02 exactInputSingle (0.1 ETH -> USDC)
  return {
    preset: "swap",
    to: "0x2626664c2603336e57b271c5c0b26f421741e481",
    valueEth: "0.1",
    gasLimit: "185000",
    fromBalanceEth: "",
    blockNumber: "",
    calldata:
      "0x04e45aaf0000000000000000000000004200000000000000000000000000000000000006000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000000000000000000000001f40000000000000000000000001111111111111111111111111111111111111111000000000000000000000000000000000000000000000000016345785d8a00000000000000000000000000000000000000000000000000000000000010d97e200000000000000000000000000000000000000000000000000000000000000000",
    signature:
      "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
    argsJson:
      '[["0x4200000000000000000000000000000000000006","0x833589fcd6edb6e08f4c7c32d4f71b54bda02913","500","0x1111111111111111111111111111111111111111","100000000000000000","282857500","0"]]',
    bytecodeInput: "",
    activeTab: "trace",
    ...baseFlags,
  }
}

export function initialHostModel(platformOrigin = "https://stack.tevm.sh"): HostModel {
  return {
    mode: "normal",
    network: "local-testnet",
    theme: "paper-light",
    firstRun: "fresh",
    addressBar: "swap.stax.eth",
    integrityStatus: "idle",
    verifiedDigest: "",
    integrityBlockReason: "",
    explorerHeadBlock: "25000000",
    walletActive: false,
    walletLabel: "Local testnet",
    ethBalanceWeiStr: "1000000000000000000",
    usdcBalanceMicroStr: INITIAL_PRACTICE_POOL.userUsdcMicro.toString(),
    poolEthReserveWeiStr: INITIAL_PRACTICE_POOL.ethReserveWei.toString(),
    poolUsdcReserveMicroStr: INITIAL_PRACTICE_POOL.usdcReserveMicro.toString(),
    swapAmountEth: "0.1",
    customSlippageBps: 50,
    customAppNameDraft: "my-swap",
    customAppSavedSlug: "",
    customAppShared: false,
    customAppShareCopied: false,
    composerSheet: "none",
    savedApps: [],
    tipAmountEth: "0.01",
    tipTotalEthWeiStr: "0",
    walletDrawerOpen: false,
    pendingSimulation: null,
    lastApprovedReceiptId: "",
    frames: [
      {
        id: "explorer-main",
        mountKey: "mount:explorer-main",
        kind: "explorer",
        title: "Activity",
        uri: "stax://local/activity",
        collapsed: true,
        versionLabel: "local",
      },
    ],
    maximizedFrameId: null,
    stageRailOpen: false,
    chat: [],
    creatorChat: [],
    activity: [],
    composerDraft: "",
    commandPaletteOpen: false,
    commandQuery: "",
    commandIndex: 0,
    mcpSheetOpen: false,
    mcpEndpoint: `${platformOrigin}/api/mcp`,
    mcpClient: "claude",
    mcpCopied: false,
    agentBridgeAvailable: false,
    agentBridgeMode: "none",
    detectedClis: [],
    agentConnected: false,
    agentName: "",
    agentTyping: false,
    agentStreamingId: "",
    agentStreamingText: "",
    simulator: makeSimulatorPreset("swap"),
    projectName: "",
    greenfield: {
      appName: "tip-jar",
      phase: "idle",
      completedSteps: 0,
      totalSteps: 4,
    },
    toastMessage: "",
    lastPolicyError: "",
    nowMs: 0,
  }
}

function activeStream(model: HostModel): ReadonlyArray<ChatEntry> {
  return model.mode === "normal" ? model.chat : model.creatorChat
}

function withActiveStream(model: HostModel, next: ReadonlyArray<ChatEntry>): HostModel {
  return model.mode === "normal" ? { ...model, chat: next } : { ...model, creatorChat: next }
}

function openSingleView(frames: ReadonlyArray<EmbeddedFrame>, nextFrame: EmbeddedFrame): ReadonlyArray<EmbeddedFrame> {
  const exists = frames.some((f) => f.id === nextFrame.id)
  if (exists) {
    return frames.map((f) =>
      f.id === nextFrame.id ? { ...f, ...nextFrame, collapsed: false } : { ...f, collapsed: true },
    )
  }
  return [...frames.map((f) => ({ ...f, collapsed: true })), { ...nextFrame, collapsed: false }]
}

function appendSystemLine(model: HostModel, text: string, extra?: Partial<ChatEntry>): HostModel {
  const stream = activeStream(model)
  const entry: ChatEntry = {
    id: `m-${model.mode}-${stream.length + 1}`,
    role: "system",
    text,
    ...extra,
  }
  return withActiveStream(model, [...stream, entry])
}

function runCommand(model: HostModel, rawCommand: string): HostModel {
  const trimmed = rawCommand.trim()
  const cmd = trimmed.toLowerCase()
  const base: HostModel = {
    ...model,
    composerDraft: "",
    commandPaletteOpen: false,
    commandQuery: "",
    commandIndex: 0,
    composerSheet: "none",
    lastPolicyError: "",
  }
  if (cmd === "/swap" || cmd === "/practice") {
    return updateHostModel(base, { _tag: "AskToSwap" })
  }
  if (cmd === "/testnet" || cmd === "/network") {
    return updateHostModel(base, { _tag: "OpenNetworkSheet" })
  }
  if (cmd === "/faucet") {
    return updateHostModel(base, { _tag: "RequestTestnetFaucet" })
  }
  if (cmd === "/reset") {
    return updateHostModel(base, { _tag: "RequestTestnetReset" })
  }
  if (cmd.startsWith("/open ")) {
    const slug = sanitizeAppSlug(trimmed.slice(6))
    const saved = base.savedApps.find((a) => a.slug === slug)
    if (saved) return updateHostModel(base, { _tag: "OpenSavedApp", slug })
    return updateHostModel(base, { _tag: "AskToSwap", promptText: `Open ${trimmed.slice(6).trim()}` })
  }
  if (cmd === "/save") {
    return updateHostModel(base, { _tag: "OpenSaveAppSheet" })
  }
  if (cmd === "/share") {
    return updateHostModel(base, { _tag: "OpenShareAppSheet" })
  }
  if (cmd === "/refuse") {
    return updateHostModel(base, { _tag: "ShowRiskyApprovalBeat", nowMs: base.nowMs || Date.now() })
  }
  if (cmd === "/theme") {
    return updateHostModel(base, { _tag: "ToggleTheme" })
  }
  if (cmd === "/browser") {
    return { ...base, mode: "normal", maximizedFrameId: null }
  }
  if (cmd === "/connect") {
    const mcpFrame: EmbeddedFrame = {
      id: "mcp-connect",
      mountKey: "mount:mcp-connect",
      kind: "mcp",
      title: "Connect your agent",
      uri: base.mcpEndpoint,
      collapsed: false,
      versionLabel: base.agentConnected ? "2-way live" : "local",
    }
    const stream = activeStream(base)
    const alreadyShown = stream.some((e) => e.cardFrameId === "mcp-connect")
    const withFrames: HostModel = { ...base, frames: openSingleView(base.frames, mcpFrame) }
    if (alreadyShown) return withFrames
    return appendSystemLine(
      withFrames,
      base.agentBridgeAvailable
        ? "Connect a local Claude Code or Codex session for instant 2-way chat, or pair any external agent via MCP."
        : "Paste this into Claude Code, Codex, or any agent that speaks MCP.",
      { cardFrameId: mcpFrame.id },
    )
  }
  if (cmd === "/simulate" || cmd === "/abi" || cmd === "/whatsabi") {
    return updateHostModel(base, {
      _tag: "OpenSimulatorWorkbench",
      preset: cmd === "/abi" ? "usdc-transfer" : cmd === "/whatsabi" ? "unverified-token" : "swap",
    })
  }
  if (cmd === "/build" || cmd === "/mcp") {
    const next: HostModel = { ...base, mode: "creator", maximizedFrameId: null }
    if (next.creatorChat.length === 0) {
      const mcpFrame: EmbeddedFrame = {
        id: "mcp-connect",
        mountKey: "mount:mcp-connect",
        kind: "mcp",
        title: "Connect your agent",
        uri: next.mcpEndpoint,
        collapsed: false,
        versionLabel: next.agentConnected ? "2-way live" : "local",
      }
      return appendSystemLine(
        { ...next, frames: openSingleView(next.frames, mcpFrame) },
        next.agentBridgeAvailable
          ? "Connect Claude Code or Codex for live 2-way chat, or paste this into any external MCP agent."
          : "Paste this into Claude Code, Codex, or any agent that speaks MCP.",
        { cardFrameId: mcpFrame.id },
      )
    }
    return next
  }
  if (cmd === "/new tip-jar" || cmd === "/new" || cmd === "/greenfield") {
    return updateHostModel(base, { _tag: "CreateLocalTipJar" })
  }
  if (cmd === "/activity" || cmd === "/explore") {
    const expFrame: EmbeddedFrame = {
      id: "explorer-main",
      mountKey: "mount:explorer-main",
      kind: "explorer",
      title: "Activity",
      uri: "stax://local/activity",
      collapsed: false,
      versionLabel: "local",
    }
    const alreadyInChat = base.chat.some((e) => e.cardFrameId === "explorer-main")
    const updatedFrames = openSingleView(base.frames, expFrame)
    if (alreadyInChat) return { ...base, mode: "normal", frames: updatedFrames }
    return appendSystemLine(
      { ...base, mode: "normal", frames: updatedFrames },
      base.activity.length === 0
        ? "No transactions recorded in this session yet."
        : `${base.activity.length} transaction${base.activity.length === 1 ? "" : "s"} recorded in this session.`,
      { cardFrameId: "explorer-main" },
    )
  }
  if (cmd === "/about") {
    return appendSystemLine(
      base,
      "Stax local-first Ethereum host. Runs apps against a local copy of Base, builds apps just in time, and simulates transactions before signing. Full verification audit is at /audit/report.html.",
    )
  }
  if (cmd === "/publish") {
    return updateHostModel(base, { _tag: "RequestPublishReview", nowMs: base.nowMs || Date.now() })
  }
  return appendSystemLine(base, `Unknown command "${trimmed}". Type / to see available commands.`)
}

export function isRiskyApproval(sim: PendingSimulation | null): boolean {
  if (!sim) return false
  return sim.kind === "risky-approval" || sim.kind === "publish" || sim.funds === "real"
}

export function updateHostModel(model: HostModel, msg: HostMessage): HostModel {
  switch (msg._tag) {
    case "SetMode": {
      if (msg.mode === "creator" && model.creatorChat.length === 0) {
        return runCommand(model, "/build")
      }
      return { ...model, mode: msg.mode, maximizedFrameId: null, composerSheet: "none", lastPolicyError: "" }
    }

    case "ToggleTheme":
      return {
        ...model,
        theme: model.theme === "paper-light" ? "paper-dark" : "paper-light",
      }

    case "NavigateStaxUri":
      return {
        ...model,
        addressBar: msg.uri,
        integrityStatus: "idle",
        verifiedDigest: "",
        integrityBlockReason: "",
      }

    case "IntegrityVerified":
      return {
        ...model,
        addressBar: msg.uri,
        integrityStatus: "verified",
        verifiedDigest: msg.digest,
        integrityBlockReason: "",
      }

    case "IntegrityBlocked":
      return {
        ...model,
        addressBar: msg.uri,
        integrityStatus: "blocked",
        verifiedDigest: "",
        integrityBlockReason: msg.reason,
        walletDrawerOpen: false,
        pendingSimulation: null,
        composerSheet: "none",
      }

    case "AskToSwap": {
      const promptText = msg.promptText?.trim() || `Swap ${model.swapAmountEth} ETH for USDC`
      const stream = model.chat
      const withUser: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        firstRun: model.firstRun === "fresh" ? "asked-swap" : model.firstRun,
        composerDraft: "",
        commandPaletteOpen: false,
        composerSheet: "none",
        lastPolicyError: "",
        chat: [...stream, { id: `u-${stream.length + 1}`, role: "user", text: promptText }],
      }
      return appendSystemLine(
        withUser,
        model.network === "local-testnet"
          ? "You do not have a swap app installed yet. You can install the published Swap app, or build a custom one right now. Everything runs on your local testnet until you switch to Base."
          : "You do not have a swap app installed yet. You can install the published Swap app, or build a custom one right now. Switch to Local testnet anytime to try it without real funds.",
        { offerSwapChoice: true },
      )
    }

    case "StartPractice":
      return updateHostModel(model, { _tag: "AskToSwap" })

    case "RequestInstallPublishedSwap":
      return { ...model, lastPolicyError: "" }

    case "PublishedSwapInstalled": {
      const swapFrame: EmbeddedFrame = {
        id: "swap-main",
        mountKey: "mount:swap-main",
        kind: "app",
        title: "Swap",
        uri: msg.staxUri,
        collapsed: false,
        verifiedFromChain: true,
        versionLabel: "1.4.0",
        manifestDigest: msg.manifestDigest,
        staxUri: msg.staxUri,
      }
      const clearedChoice = model.chat.map((e) => (e.offerSwapChoice ? { ...e, offerSwapChoice: false } : e))
      const nextBase: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        firstRun: model.firstRun === "fresh" || model.firstRun === "asked-swap" ? "opened" : model.firstRun,
        chat: clearedChoice,
        frames: openSingleView(model.frames, swapFrame),
        lastPolicyError: "",
      }
      return appendSystemLine(
        nextBase,
        `Installed Swap 1.4.0 (${msg.verifiedFiles} files verified). ${model.network === "local-testnet" ? `Local testnet ready with ${formatWeiToEth(BigInt(model.ethBalanceWeiStr))} test ETH.` : "Connected to Base."}`,
        { cardFrameId: "swap-main" },
      )
    }

    case "BuildCustomSwapJit": {
      const slug = model.customAppSavedSlug
      const customFrame: EmbeddedFrame = {
        id: "custom-swap-main",
        mountKey: "mount:custom-swap-main",
        kind: "custom-swap",
        title: slug || "Custom swap",
        uri: slug ? `stax://local/${slug}@0.1.0` : "stax://jit/custom-swap",
        collapsed: false,
        verifiedFromChain: model.customAppShared,
        versionLabel: model.customAppShared ? "0.1.0 · shareable" : slug ? "saved" : "custom · unsaved",
        savedSlug: slug || undefined,
        isShared: model.customAppShared,
      }
      const clearedChoice = model.chat.map((e) => (e.offerSwapChoice ? { ...e, offerSwapChoice: false } : e))
      const hasCard = clearedChoice.some((e) => e.cardFrameId === "custom-swap-main")
      const nextBase: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        firstRun: model.firstRun === "fresh" || model.firstRun === "asked-swap" ? "opened" : model.firstRun,
        chat: clearedChoice,
        frames: openSingleView(model.frames, customFrame),
        composerSheet: "none",
        lastPolicyError: "",
      }
      if (hasCard) return nextBase
      return appendSystemLine(
        nextBase,
        `Built a custom swap app with quick ETH presets and a slippage guard. ${model.network === "local-testnet" ? `It runs on your local testnet with ${formatWeiToEth(BigInt(model.ethBalanceWeiStr))} test ETH.` : "It runs against Base."}`,
        { cardFrameId: "custom-swap-main" },
      )
    }

    case "SetCustomSlippageBps":
      return {
        ...model,
        customSlippageBps: msg.bps,
        walletDrawerOpen: false,
        pendingSimulation: null,
      }

    case "ToggleCustomSource":
      return {
        ...model,
        frames: model.frames.map((f) => (f.id === msg.frameId ? { ...f, sourceOpen: !f.sourceOpen } : f)),
      }

    case "OpenSaveAppSheet":
      return {
        ...model,
        composerSheet: "save-app",
        walletDrawerOpen: false,
        commandPaletteOpen: false,
        customAppNameDraft: model.customAppSavedSlug || model.customAppNameDraft || "my-swap",
        lastPolicyError: "",
      }

    case "OpenShareAppSheet":
      return {
        ...model,
        composerSheet: "share-app",
        walletDrawerOpen: false,
        commandPaletteOpen: false,
        customAppNameDraft: model.customAppSavedSlug || model.customAppNameDraft || "my-swap",
        lastPolicyError: "",
      }

    case "OpenNetworkSheet":
      return {
        ...model,
        walletActive: true,
        composerSheet: "network",
        walletDrawerOpen: false,
        commandPaletteOpen: false,
        lastPolicyError: "",
      }

    case "SetNetwork": {
      const label = msg.network === "local-testnet" ? "Local testnet" : "Base"
      const next: HostModel = {
        ...model,
        network: msg.network,
        walletActive: true,
        walletLabel: label,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }
      if (model.network === msg.network) return next
      return appendSystemLine(
        next,
        msg.network === "local-testnet"
          ? `Switched to Local testnet (${formatWeiToEth(BigInt(model.ethBalanceWeiStr))} test ETH, block #${Number(model.explorerHeadBlock).toLocaleString("en-US")}). Zero real funds at risk.`
          : "Switched to Base (real funds mode). Transactions require Cmd+Enter confirmation. Switch back to Local testnet anytime.",
      )
    }

    case "RequestTestnetFaucet":
      return {
        ...model,
        network: "local-testnet",
        walletActive: true,
        walletLabel: "Local testnet",
        lastPolicyError: "",
      }

    case "TestnetFaucetApplied": {
      const next: HostModel = {
        ...model,
        network: "local-testnet",
        walletActive: true,
        walletLabel: "Local testnet",
        ethBalanceWeiStr: msg.nextEthWeiStr,
        explorerHeadBlock: msg.blockNumber,
        lastPolicyError: "",
      }
      return appendSystemLine(
        next,
        `Minted +1 test ETH on your local testnet (now ${formatWeiToEth(BigInt(msg.nextEthWeiStr))} ETH · block #${Number(msg.blockNumber).toLocaleString("en-US")}).`,
      )
    }

    case "RequestTestnetReset":
      return {
        ...model,
        network: "local-testnet",
        walletActive: true,
        walletLabel: "Local testnet",
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }

    case "TestnetResetApplied": {
      const next: HostModel = {
        ...model,
        network: "local-testnet",
        walletActive: true,
        walletLabel: "Local testnet",
        ethBalanceWeiStr: msg.nextEthWeiStr,
        usdcBalanceMicroStr: INITIAL_PRACTICE_POOL.userUsdcMicro.toString(),
        poolEthReserveWeiStr: INITIAL_PRACTICE_POOL.ethReserveWei.toString(),
        poolUsdcReserveMicroStr: INITIAL_PRACTICE_POOL.usdcReserveMicro.toString(),
        tipTotalEthWeiStr: "0",
        explorerHeadBlock: msg.blockNumber,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }
      return appendSystemLine(
        next,
        `Reset local testnet to a fresh ${formatWeiToEth(BigInt(msg.nextEthWeiStr))} ETH snapshot (block #${Number(msg.blockNumber).toLocaleString("en-US")}).`,
      )
    }

    case "UpdateCustomAppNameDraft":
      return { ...model, customAppNameDraft: msg.value, lastPolicyError: "" }

    case "SubmitSaveCustomApp":
      return { ...model, lastPolicyError: "" }

    case "CustomAppSealed": {
      const record: SavedCustomApp = {
        slug: msg.slug,
        version: msg.version,
        slippageBps: model.customSlippageBps,
        defaultAmountEth: model.swapAmountEth,
        manifestDigest: msg.manifestDigest,
        staxUri: msg.staxUri,
        shareUrl: msg.shareUrl,
        vfsPath: msg.vfsPath,
        shared: msg.shared,
      }
      const nextSaved = [record, ...model.savedApps.filter((a) => a.slug !== msg.slug)]
      const nextFrames = model.frames.map((f) =>
        f.id === "custom-swap-main"
          ? {
              ...f,
              title: msg.slug,
              uri: msg.staxUri,
              savedSlug: msg.slug,
              isShared: msg.shared,
              verifiedFromChain: msg.shared,
              manifestDigest: msg.manifestDigest,
              staxUri: msg.staxUri,
              shareUrl: msg.shareUrl,
              versionLabel: msg.shared ? `${msg.version} · shareable` : `${msg.version} · saved`,
            }
          : f,
      )
      const nextBase: HostModel = {
        ...model,
        composerSheet: "none",
        customAppNameDraft: msg.slug,
        customAppSavedSlug: msg.slug,
        customAppShared: msg.shared,
        customAppShareCopied: false,
        savedApps: nextSaved,
        frames: nextFrames,
        firstRun: msg.shared ? "shared" : "saved",
        lastPolicyError: "",
      }
      if (msg.shared) {
        return appendSystemLine(
          nextBase,
          `Sealed "${msg.slug}" (${msg.version}) and made it shareable. Anyone with this link verifies the exact same files before running it.`,
          {
            shareUrl: msg.shareUrl,
            staxUri: msg.staxUri,
            detailsText: `Seal ${msg.manifestDigest} · Stored at ${msg.vfsPath}`,
          },
        )
      }
      return appendSystemLine(
        nextBase,
        `Saved "${msg.slug}" to this computer. Reopen it anytime with /open ${msg.slug}, or make it shareable.`,
        {
          detailsText: `Seal ${msg.manifestDigest} · Stored at ${msg.vfsPath}`,
        },
      )
    }

    case "OpenSavedApp": {
      const saved = model.savedApps.find((a) => a.slug === msg.slug)
      if (!saved) return appendSystemLine(model, `No saved app named "${msg.slug}".`)
      const frame: EmbeddedFrame = {
        id: "custom-swap-main",
        mountKey: "mount:custom-swap-main",
        kind: "custom-swap",
        title: saved.slug,
        uri: saved.staxUri,
        collapsed: false,
        verifiedFromChain: saved.shared,
        manifestDigest: saved.manifestDigest,
        staxUri: saved.staxUri,
        shareUrl: saved.shareUrl,
        savedSlug: saved.slug,
        isShared: saved.shared,
        versionLabel: saved.shared ? `${saved.version} · shareable` : `${saved.version} · saved`,
      }
      const nextBase: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        customSlippageBps: saved.slippageBps,
        swapAmountEth: saved.defaultAmountEth,
        customAppSavedSlug: saved.slug,
        customAppShared: saved.shared,
        frames: openSingleView(model.frames, frame),
      }
      if (model.chat.some((e) => e.cardFrameId === "custom-swap-main")) return nextBase
      return appendSystemLine(nextBase, `Opened your saved app "${saved.slug}".`, {
        cardFrameId: "custom-swap-main",
      })
    }

    case "OpenVerifiedSharedApp": {
      const record: SavedCustomApp = {
        slug: msg.slug,
        version: msg.version,
        slippageBps: msg.slippageBps,
        defaultAmountEth: msg.defaultAmountEth,
        manifestDigest: msg.manifestDigest,
        staxUri: msg.staxUri,
        shareUrl: msg.shareUrl,
        vfsPath: msg.vfsPath,
        shared: true,
      }
      const nextSaved = [record, ...model.savedApps.filter((a) => a.slug !== msg.slug)]
      const frame: EmbeddedFrame = {
        id: "custom-swap-main",
        mountKey: "mount:custom-swap-main",
        kind: "custom-swap",
        title: msg.slug,
        uri: msg.staxUri,
        collapsed: false,
        verifiedFromChain: true,
        manifestDigest: msg.manifestDigest,
        staxUri: msg.staxUri,
        shareUrl: msg.shareUrl,
        savedSlug: msg.slug,
        isShared: true,
        versionLabel: `${msg.version} · shareable`,
      }
      const nextBase: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        firstRun: "opened",
        customSlippageBps: msg.slippageBps,
        swapAmountEth: msg.defaultAmountEth,
        customAppNameDraft: msg.slug,
        customAppSavedSlug: msg.slug,
        customAppShared: true,
        savedApps: nextSaved,
        frames: openSingleView(model.frames, frame),
        lastPolicyError: "",
      }
      return appendSystemLine(
        nextBase,
        `Opened "${msg.slug}" (${msg.version}) from share link. Files match the link seal.`,
        {
          cardFrameId: "custom-swap-main",
          detailsText: `Seal ${msg.manifestDigest} · Stored at ${msg.vfsPath}`,
        },
      )
    }

    case "RequestCopyShareLink":
      return { ...model, customAppShareCopied: false }

    case "MarkShareCopied":
      return { ...model, customAppShareCopied: true }

    case "UpdateSwapInput":
      return {
        ...model,
        swapAmountEth: msg.amountEth,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }

    case "UpdateTipInput":
      return {
        ...model,
        tipAmountEth: msg.amountEth,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }

    case "RequestSwapPreview":
    case "RequestSignActivePreview":
      return { ...model, lastPolicyError: "" }

    case "RequestCopyMcp":
      return { ...model, mcpCopied: false }

    case "RequestHostReverify":
      return {
        ...model,
        integrityStatus: "idle",
        verifiedDigest: "",
        integrityBlockReason: "",
      }

    case "OpenWalletDrawer":
      return {
        ...model,
        walletDrawerOpen: true,
        pendingSimulation: {
          ...msg.simulation,
          traceOpen: msg.simulation.traceOpen ?? false,
          traceTab: msg.simulation.traceTab ?? "tokens",
          resimValueDraft: msg.simulation.resimValueDraft ?? msg.simulation.valueEth,
          resimGasDraft: msg.simulation.resimGasDraft ?? "185000",
          resimBalanceDraft: msg.simulation.resimBalanceDraft ?? "",
          resimBlockDraft: msg.simulation.resimBlockDraft ?? "",
          resimCalldataDraft:
            msg.simulation.resimCalldataDraft ?? msg.simulation.trace?.decodedCall.rawCalldata ?? "",
        },
        commandPaletteOpen: false,
        composerSheet: "none",
        lastPolicyError: "",
      }

    case "ToggleApprovalTrace": {
      if (!model.pendingSimulation) return model
      return {
        ...model,
        pendingSimulation: {
          ...model.pendingSimulation,
          traceOpen: !(model.pendingSimulation.traceOpen === true),
        },
      }
    }

    case "SelectApprovalTraceTab": {
      if (!model.pendingSimulation) return model
      return {
        ...model,
        pendingSimulation: {
          ...model.pendingSimulation,
          traceOpen: true,
          traceTab: msg.tab,
        },
      }
    }

    case "UpdateResimDraft": {
      if (!model.pendingSimulation) return model
      const sim = model.pendingSimulation
      return {
        ...model,
        pendingSimulation: {
          ...sim,
          ...(msg.field === "value" ? { resimValueDraft: msg.value } : {}),
          ...(msg.field === "gas" ? { resimGasDraft: msg.value } : {}),
          ...(msg.field === "balance" ? { resimBalanceDraft: msg.value } : {}),
          ...(msg.field === "block" ? { resimBlockDraft: msg.value } : {}),
          ...(msg.field === "calldata" ? { resimCalldataDraft: msg.value } : {}),
        },
      }
    }

    case "RequestResimulateActivePreview":
      return model

    case "OpenTraceInSimulator": {
      const sim = model.pendingSimulation
      const trace = sim?.trace
      const baseSim = trace
        ? {
            ...model.simulator,
            preset: "custom",
            to: trace.to,
            valueEth: trace.valueEth,
            gasLimit: trace.gasLimit.replace(/,/g, ""),
            calldata: trace.decodedCall.rawCalldata,
            signature: trace.decodedCall.signature,
            trace,
            previousTrace: null,
            decodedPreview: trace.decodedCall,
            whatsAbiPreview: trace.whatsAbi,
            activeTab: "trace" as const,
            selectedFrameId: trace.callTrace?.[0]?.id ?? "call-0",
            expandedFrameId: "",
            activeWhatIf: "",
            overridesOpen: false,
            composerOpen: false,
            errorText: "",
          }
        : model.simulator
      const next = updateHostModel(
        { ...model, walletDrawerOpen: false, pendingSimulation: null, simulator: baseSim },
        { _tag: "OpenSimulatorWorkbench" },
      )
      return next
    }

    case "OpenSimulatorWorkbench": {
      const nextSim = msg.preset ? makeSimulatorPreset(msg.preset) : model.simulator
      const simFrame: EmbeddedFrame = {
        id: "simulator-main",
        mountKey: "mount:simulator-main",
        kind: "simulator",
        title: "Transaction Simulator",
        uri: "stax://local/simulator",
        collapsed: false,
        versionLabel: "Local testnet",
      }
      const stream = activeStream(model)
      const alreadyInChat = stream.some((e) => e.cardFrameId === "simulator-main")
      const nextModel: HostModel = {
        ...model,
        walletActive: true,
        simulator: nextSim,
        frames: openSingleView(model.frames, simFrame),
        composerDraft: "",
        commandPaletteOpen: false,
        composerSheet: "none",
      }
      if (alreadyInChat) return nextModel
      return appendSystemLine(
        nextModel,
        "Inspect asset flows, call traces, storage slot diffs, ABI params, and WhatsABI selectors on your local fork.",
        { cardFrameId: "simulator-main" },
      )
    }

    case "SelectSimulatorPreset": {
      const nextPreset = makeSimulatorPreset(msg.preset)
      return {
        ...model,
        simulator: {
          ...nextPreset,
          rawMode: model.simulator.rawMode,
          showDiffGhosts: model.simulator.showDiffGhosts,
        },
      }
    }

    case "UpdateSimulatorField":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          [msg.field]: msg.value,
          errorText: "",
        },
      }

    case "SelectSimulatorTab":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          activeTab: msg.tab,
        },
      }

    case "SimUi": {
      const sim = model.simulator
      const op = msg.op
      const arg = msg.arg ?? ""
      if (op === "overrides") return { ...model, simulator: { ...sim, overridesOpen: !sim.overridesOpen } }
      if (op === "composer") return { ...model, simulator: { ...sim, composerOpen: !sim.composerOpen } }
      if (op === "abiStudio") return { ...model, simulator: { ...sim, abiStudioOpen: !sim.abiStudioOpen } }
      if (op === "raw") return { ...model, simulator: { ...sim, rawMode: !sim.rawMode } }
      if (op === "ghosts") return { ...model, simulator: { ...sim, showDiffGhosts: !sim.showDiffGhosts } }
      if (op === "select") {
        return {
          ...model,
          simulator: {
            ...sim,
            activeTab: "trace",
            selectedFrameId: arg,
            expandedFrameId: sim.selectedFrameId === arg && sim.expandedFrameId === arg ? "" : arg,
          },
        }
      }
      if (op === "expand") {
        const targetId = arg || sim.selectedFrameId || sim.trace?.callTrace?.[0]?.id || "call-0"
        return {
          ...model,
          simulator: {
            ...sim,
            selectedFrameId: targetId,
            expandedFrameId: sim.expandedFrameId === targetId ? "" : targetId,
          },
        }
      }
      if (op === "step") {
        const frames = sim.trace?.callTrace ?? []
        if (frames.length === 0) return model
        const delta = Number(arg) || 1
        const curIdx = Math.max(0, frames.findIndex((f) => f.id === sim.selectedFrameId))
        const nextFrame = frames[Math.max(0, Math.min(frames.length - 1, curIdx + delta))]
        return nextFrame
          ? {
              ...model,
              simulator: {
                ...sim,
                activeTab: "trace",
                selectedFrameId: nextFrame.id,
                expandedFrameId: sim.expandedFrameId ? nextFrame.id : "",
              },
            }
          : model
      }
      if (op === "error") {
        const failing = [...(sim.trace?.callTrace ?? [])].reverse().find((f) => !f.succeeded)
        return failing
          ? { ...model, simulator: { ...sim, activeTab: "trace", selectedFrameId: failing.id, expandedFrameId: failing.id } }
          : model
      }
      return model
    }

    case "ApplyRevertFix": {
      const fix = model.simulator.trace?.suggestedFix
      if (!fix) return model
      const sim = model.simulator
      if (fix.kind === "gas") {
        return {
          ...model,
          simulator: {
            ...sim,
            gasLimit: fix.value,
            activeWhatIf: "",
            errorText: "",
          },
        }
      }
      if (fix.kind === "balance") {
        return {
          ...model,
          simulator: {
            ...sim,
            fromBalanceEth: fix.value,
            activeWhatIf: "",
            errorText: "",
          },
        }
      }
      return {
        ...model,
        simulator: {
          ...sim,
          blockNumber: fix.value,
          activeWhatIf: "",
          errorText: "",
        },
      }
    }

    case "AskAgentAboutTrace": {
      const trace = model.simulator.trace
      if (!trace || !model.agentConnected) return model
      const prompt = [
        `Inspect my simulation Run #${trace.runNumber} (${trace.succeeded ? "Passed" : `Reverted: ${trace.revertReason ?? "revert"}`}):`,
        `Target: ${trace.toLabel} (${trace.to}) · ${trace.decodedCall.functionName}() [${trace.decodedCall.selector}]`,
        `Gas: ${trace.gasUsed} / ${trace.gasLimit} · Value: ${trace.valueEth} ETH · ${trace.storageDiffs.length} storage writes · ${trace.logs.length} logs`,
        ...(trace.warnings.length > 0 ? [`Warnings: ${trace.warnings.join(" | ")}`] : []),
        "What risks or edge cases should I check before signing?",
      ].join("\n")
      const stream = activeStream(model)
      const withUser = withActiveStream(
        {
          ...model,
          maximizedFrameId: null,
          stageRailOpen: false,
          composerDraft: "",
          commandPaletteOpen: false,
          agentTyping: true,
          agentStreamingId: "",
          agentStreamingText: "",
        },
        [...stream, { id: `u-${stream.length + 1}`, role: "user", text: prompt }],
      )
      return withUser
    }

    case "SendQuickAgentPrompt": {
      const text = msg.text.trim()
      if (!text) return model
      return updateHostModel({ ...model, composerDraft: text }, { _tag: "SubmitComposer" })
    }

    case "ApplySimulatorWhatIf": {
      const sim = model.simulator
      if (msg.kind === "oog") {
        return {
          ...model,
          simulator: {
            ...sim,
            gasLimit: "30000",
            activeWhatIf: "oog",
            overridesOpen: true,
            errorText: "",
          },
        }
      }
      if (msg.kind === "whale-5x") {
        const basePreset = makeSimulatorPreset(sim.preset === "custom" ? "swap" : sim.preset)
        const baseVal = Number.parseFloat(basePreset.valueEth || "0.1")
        const nextVal = Number.isFinite(baseVal) && baseVal > 0 ? String(Number((baseVal * 5).toFixed(4))) : "0.5"
        return {
          ...model,
          simulator: {
            ...sim,
            valueEth: nextVal,
            fromBalanceEth: sim.fromBalanceEth || "10",
            activeWhatIf: "whale-5x",
            overridesOpen: true,
            errorText: "",
          },
        }
      }
      if (msg.kind === "fund-10eth") {
        return {
          ...model,
          simulator: {
            ...sim,
            fromBalanceEth: "10",
            activeWhatIf: "fund-10eth",
            overridesOpen: true,
            errorText: "",
          },
        }
      }
      if (msg.kind === "next-block") {
        const curBlock = Number.parseInt(sim.blockNumber || sim.trace?.blockNumber || model.explorerHeadBlock || "25000000", 10)
        return {
          ...model,
          simulator: {
            ...sim,
            blockNumber: String((Number.isFinite(curBlock) ? curBlock : 25000000) + 1),
            activeWhatIf: "next-block",
            overridesOpen: true,
            errorText: "",
          },
        }
      }
      const clean = makeSimulatorPreset(sim.preset === "custom" ? "swap" : sim.preset)
      return {
        ...model,
        simulator: {
          ...clean,
          rawMode: sim.rawMode,
          showDiffGhosts: sim.showDiffGhosts,
          previousTrace: sim.trace,
          overridesOpen: sim.overridesOpen,
        },
      }
    }

    case "UseWhatsAbiSelectorInEncoder":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          signature: msg.signature.startsWith("function ") ? msg.signature : `function ${msg.signature}`,
          activeTab: "calldata",
          abiStudioOpen: true,
          errorText: "",
        },
      }

    case "RequestCopySimText":
      return { ...model, simulator: { ...model.simulator, copiedTag: "" } }

    case "MarkSimCopied":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          copiedTag: msg.tag,
        },
      }

    case "SimulatorViewLoaded":
      return { ...model }

    case "RequestRunSimulator":
    case "RequestEncodeAbi":
    case "RequestDecodeAbi":
    case "RequestWhatsAbiExtract":
      return { ...model, simulator: { ...model.simulator, errorText: "" } }

    case "SimulatorTraceReceived": {
      const frames = msg.trace.callTrace ?? []
      const deepestFail = !msg.trace.succeeded ? [...frames].reverse().find((f) => !f.succeeded) : undefined
      const defaultSelected = deepestFail?.id ?? frames[0]?.id ?? "call-0"
      const autoExpand = deepestFail
        ? deepestFail.id
        : model.maximizedFrameId === "simulator-main"
          ? defaultSelected
          : ""
      return {
        ...model,
        simulator: {
          ...model.simulator,
          previousTrace: model.simulator.trace,
          trace: msg.trace,
          ...(msg.trace.decodedCall.rawCalldata.startsWith("0x") && msg.trace.decodedCall.rawCalldata.length > 2
            ? { calldata: msg.trace.decodedCall.rawCalldata }
            : {}),
          decodedPreview: msg.trace.decodedCall,
          whatsAbiPreview: msg.trace.whatsAbi,
          selectedFrameId: defaultSelected,
          expandedFrameId: autoExpand,
          activeTab: deepestFail ? "trace" : model.simulator.activeTab,
          errorText: "",
        },
      }
    }

    case "AbiEncodedResult":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          calldata: msg.calldata,
          errorText: "",
        },
      }

    case "AbiDecodedResult":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          decodedPreview: msg.decoded,
          signature:
            msg.decoded.abiSource !== "raw-words" ? msg.decoded.signature : model.simulator.signature,
          activeTab: "calldata",
          errorText: "",
        },
      }

    case "WhatsAbiResultReceived":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          whatsAbiPreview: msg.report,
          activeTab: "whatsabi",
          errorText: "",
        },
      }

    case "SimulatorError":
      return {
        ...model,
        simulator: {
          ...model.simulator,
          errorText: msg.message,
        },
      }

    case "OpenAgentSheet":
      return {
        ...model,
        composerSheet: model.composerSheet === "agent" ? "none" : "agent",
        walletDrawerOpen: false,
        commandPaletteOpen: false,
        lastPolicyError: "",
      }

    case "BridgeDetected":
      return {
        ...model,
        agentBridgeAvailable: msg.available,
        detectedClis: msg.detectedClis,
        mcpEndpoint: msg.mcpEndpoint ?? model.mcpEndpoint,
      }

    case "AgentStatusUpdated":
      return {
        ...model,
        agentConnected: msg.connected,
        agentName: msg.connected ? msg.agentName : "",
        agentBridgeMode: msg.connected ? msg.mode : "none",
        agentTyping: msg.connected ? model.agentTyping : false,
        agentStreamingText: msg.connected ? model.agentStreamingText : "",
        agentStreamingId: msg.connected ? model.agentStreamingId : "",
        composerSheet: msg.connected && model.composerSheet === "agent" ? "none" : model.composerSheet,
        frames: model.frames.map((f) =>
          f.id === "mcp-connect" ? { ...f, versionLabel: msg.connected ? "2-way live" : "local" } : f,
        ),
      }

    case "AgentTypingUpdated":
      return {
        ...model,
        agentTyping: msg.typing,
        ...(msg.typing ? {} : { agentStreamingId: "", agentStreamingText: "" }),
      }

    case "AgentStreamDelta":
      return {
        ...model,
        agentTyping: true,
        agentStreamingId: msg.messageId,
        agentStreamingText:
          model.agentStreamingId === msg.messageId
            ? `${model.agentStreamingText}${msg.delta}`
            : msg.delta,
      }

    case "AgentMessageReceived": {
      const stream = activeStream(model)
      if (stream.some((e) => e.id === msg.id)) {
        return { ...model, agentTyping: false, agentStreamingId: "", agentStreamingText: "" }
      }
      const nextStream: ReadonlyArray<ChatEntry> = [
        ...stream,
        {
          id: msg.id,
          role: "agent",
          text: msg.text,
          agentName: msg.agentName,
        },
      ]
      return {
        ...withActiveStream(model, nextStream),
        agentTyping: false,
        agentStreamingId: "",
        agentStreamingText: "",
      }
    }

    case "RequestConnectAgent":
    case "RequestDisconnectAgent":
    case "RequestStopAgent":
      return model

    case "ShowRiskyApprovalBeat":
      return {
        ...model,
        walletDrawerOpen: true,
        commandPaletteOpen: false,
        composerSheet: "none",
        lastPolicyError: "",
        pendingSimulation: {
          receiptId: "risk-demo-1",
          to: "0x3f91a04c8b201e77d41c92a1e8f0043b9a2c0000",
          valueEth: "0",
          gasUsed: "46,210",
          succeeded: true,
          funds: "practice",
          kind: "risky-approval",
          warningText: "This lets 0x3f91\u20260000 take all of your USDC at any time. You receive nothing.",
          provenanceLine: "Ran on this computer before signing.",
          armedAtMs: msg.nowMs,
        },
      }

    case "RequestPublishReview":
      return {
        ...model,
        walletDrawerOpen: true,
        commandPaletteOpen: false,
        composerSheet: "none",
        lastPolicyError: "",
        pendingSimulation: {
          receiptId: "publish-tip-jar-0.1.0",
          to: "0x8a3e000000000000000000000000000000004f91",
          valueEth: "0",
          gasUsed: "64,120",
          succeeded: true,
          funds: "real",
          kind: "publish",
          payLabel: "About $0.03 network fee",
          receiveLabel: `${model.projectName || "tip-jar"} 0.1.0 pinned permanently`,
          provenanceLine: "Publishing pins the exact files on Base. This cannot be overwritten.",
          armedAtMs: msg.nowMs,
        },
      }

    case "CancelWalletTx": {
      const wasRisk = model.pendingSimulation?.kind === "risky-approval"
      const cleared: HostModel = {
        ...model,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastPolicyError: "",
      }
      if (wasRisk) {
        return appendSystemLine(
          { ...cleared, firstRun: "refused" },
          "Refused. Nothing changed.",
        )
      }
      return cleared
    }

    case "ApproveWalletTx": {
      if (msg.trigger === "agent") {
        return appendSystemLine(
          {
            ...model,
            lastPolicyError: "PersonOnlyViolationError: wallet/approve cannot be triggered by agent",
          },
          "An agent asked to approve a transaction. Only you can do that.",
        )
      }
      if (!model.pendingSimulation || !model.pendingSimulation.succeeded) {
        return {
          ...model,
          lastPolicyError: "SimulationRequiredError: cannot approve without succeeded ZEVM simulation",
        }
      }
      const risky = isRiskyApproval(model.pendingSimulation)
      if (risky) {
        const armedAt = model.pendingSimulation.armedAtMs ?? 0
        const now = msg.nowMs ?? armedAt + RISK_ARM_DELAY_MS
        if (!msg.forceChord || now < armedAt + RISK_ARM_DELAY_MS) {
          return {
            ...model,
            lastPolicyError: "High-risk actions require Cmd+Enter after review.",
          }
        }
      }
      const receiptId = model.pendingSimulation.receiptId
      const wasPublish = model.pendingSimulation.kind === "publish"
      const baseApproved: HostModel = {
        ...model,
        walletDrawerOpen: false,
        lastApprovedReceiptId: receiptId,
        pendingSimulation: null,
        lastPolicyError: "",
      }
      if (wasPublish) {
        return appendSystemLine(
          {
            ...baseApproved,
            greenfield: { ...baseApproved.greenfield, phase: "verified", completedSteps: 4 },
          },
          `Prepared ${baseApproved.projectName || "tip-jar"} 0.1.0 for Base publication (local testnet).`,
        )
      }
      return baseApproved
    }

    case "RecordSwapSettlement": {
      const summary = msg.isTip
        ? `Sent ${msg.ethDisplay} ETH to tip-jar.`
        : `Swapped ${msg.ethDisplay} ETH for ${msg.usdcDisplay} USDC.`
      const suffix = msg.matchedPreview ? " Same as the preview." : " Output differed from preview."
      const nextActivity: ActivityEntry = {
        txDigest: msg.txDigest,
        receiptId: msg.receiptId,
        summary,
        matchedPreview: msg.matchedPreview,
        gasUsed: msg.gasUsed,
        envelopeDigest: msg.envelopeDigest,
        replayed: false,
      }
      const nextTipTotal = msg.tipAddedWeiStr
        ? (BigInt(model.tipTotalEthWeiStr) + BigInt(msg.tipAddedWeiStr)).toString()
        : model.tipTotalEthWeiStr
      const targetFrameId = msg.isTip
        ? "tip-jar-main"
        : model.frames.some((f) => f.id === "custom-swap-main" && f.collapsed !== true)
          ? "custom-swap-main"
          : "swap-main"
      const nextFrames = model.frames.map((f) =>
        f.id === targetFrameId ? { ...f, lastSummary: summary } : f,
      )
      const nextFirstRun: FirstRunStep =
        !msg.isTip && (model.firstRun === "fresh" || model.firstRun === "asked-swap" || model.firstRun === "opened")
          ? "swapped"
          : model.firstRun
      const nextModel: HostModel = {
        ...model,
        walletDrawerOpen: false,
        pendingSimulation: null,
        lastApprovedReceiptId: msg.receiptId,
        ethBalanceWeiStr: msg.nextEthWeiStr,
        usdcBalanceMicroStr: msg.nextUsdcMicroStr,
        poolEthReserveWeiStr: msg.nextPoolEthWeiStr,
        poolUsdcReserveMicroStr: msg.nextPoolUsdcMicroStr,
        tipTotalEthWeiStr: nextTipTotal,
        explorerHeadBlock: msg.blockNumber ?? model.explorerHeadBlock,
        firstRun: nextFirstRun,
        activity: [nextActivity, ...model.activity],
        frames: nextFrames,
        lastPolicyError: "",
      }
      return appendSystemLine(nextModel, `${summary}${suffix}`, {
        matchedPreview: msg.matchedPreview,
        detailsText: `Receipt ${msg.receiptId} · Gas ${msg.gasUsed} · Digest ${msg.txDigest}`,
      })
    }

    case "ReplayActivityTx":
      return {
        ...model,
        activity: model.activity.map((a, idx) => (idx === msg.index ? { ...a, replayed: true } : a)),
      }

    case "SelectMcpClient":
      return { ...model, mcpClient: msg.client, mcpCopied: false }

    case "MarkMcpCopied":
      return { ...model, mcpCopied: true }

    case "CreateLocalTipJar": {
      const tipFrame: EmbeddedFrame = {
        id: "tip-jar-main",
        mountKey: "mount:tip-jar-main",
        kind: "tip-jar",
        title: "tip-jar",
        uri: "stax://local/tip-jar",
        collapsed: false,
        verifiedFromChain: false,
        versionLabel: "not published",
      }
      const nextBase: HostModel = {
        ...model,
        mode: "creator",
        walletActive: true,
        projectName: "tip-jar",
        firstRun: "done",
        frames: openSingleView(model.frames, tipFrame),
        greenfield: {
          appName: "tip-jar",
          phase: "sealing",
          completedSteps: 3,
          totalSteps: 4,
        },
        composerDraft: "",
        commandPaletteOpen: false,
      }
      return appendSystemLine(
        nextBase,
        "Created tip-jar on your local testnet. Try sending a test tip, or expand with Cmd+E.",
        { cardFrameId: "tip-jar-main" },
      )
    }

    case "OpenFrame":
      if (model.frames.some((f) => f.id === msg.frame.id)) return model
      return { ...model, frames: [...model.frames, msg.frame] }

    case "ToggleFrameCollapsed":
      return {
        ...model,
        frames: model.frames.map((f) =>
          f.id === msg.frameId ? { ...f, collapsed: !f.collapsed } : f.collapsed ? f : { ...f, collapsed: true },
        ),
      }

    case "ToggleFrameProof":
      return {
        ...model,
        frames: model.frames.map((f) => (f.id === msg.frameId ? { ...f, proofOpen: !f.proofOpen } : f)),
      }

    case "MaximizeFrame":
      if (msg.trigger === "agent") {
        return {
          ...model,
          lastPolicyError: "PersonOnlyViolationError: view/maximize cannot be triggered by agent",
        }
      }
      if (!model.frames.some((f) => f.id === msg.frameId)) {
        return { ...model, lastPolicyError: `FrameNotFound: ${msg.frameId}` }
      }
      // Preserves `model.frames` reference & mountKeys verbatim -> zero remount!
      const autoExpandSim =
        msg.frameId === "simulator-main" && !model.simulator.expandedFrameId
          ? {
              ...model.simulator,
              expandedFrameId:
                model.simulator.selectedFrameId ||
                model.simulator.trace?.callTrace?.[0]?.id ||
                "call-0",
            }
          : model.simulator
      return {
        ...model,
        maximizedFrameId: msg.frameId,
        stageRailOpen: model.mode === "creator",
        simulator: autoExpandSim,
        lastPolicyError: "",
      }

    case "MinimizeFrame":
      if (msg.trigger === "agent") {
        return {
          ...model,
          lastPolicyError: "PersonOnlyViolationError: view/minimize cannot be triggered by agent",
        }
      }
      return { ...model, maximizedFrameId: null, stageRailOpen: false, lastPolicyError: "" }

    case "ToggleStageRail":
      return { ...model, stageRailOpen: !model.stageRailOpen }

    case "AppendChat":
      return withActiveStream(model, [...activeStream(model), msg.entry])

    case "UpdateComposerDraft": {
      const isCmd = msg.value.startsWith("/")
      return {
        ...model,
        composerDraft: msg.value,
        commandPaletteOpen: isCmd,
        commandQuery: isCmd ? msg.value : "",
        commandIndex: 0,
      }
    }

    case "MoveCommandIndex": {
      const filtered = getFilteredCommands(model.commandQuery, model.savedApps)
      if (filtered.length === 0) return model
      const nextIdx = (model.commandIndex + msg.delta + filtered.length) % filtered.length
      return { ...model, commandIndex: nextIdx }
    }

    case "SubmitComposer": {
      if (model.commandPaletteOpen) {
        const filtered = getFilteredCommands(model.commandQuery, model.savedApps)
        const picked = filtered[model.commandIndex] ?? filtered[0]
        if (picked) return runCommand(model, picked.command)
      }
      const parsed = resolveInput(model.composerDraft)
      if (parsed.kind === "empty") {
        if (model.mode === "normal" && model.chat.some((e) => e.offerSwapChoice === true)) {
          return updateHostModel(model, { _tag: "BuildCustomSwapJit" })
        }
        const rec = deriveRecommendation(model)
        if (!rec) return model
        if (rec.kind === "ask-swap") return updateHostModel(model, { _tag: "AskToSwap" })
        if (rec.kind === "save") return updateHostModel(model, { _tag: "OpenSaveAppSheet" })
        if (rec.kind === "share") return updateHostModel(model, { _tag: "OpenShareAppSheet" })
        if (rec.kind === "build") return runCommand(model, "/build")
        if (rec.kind === "risk") return updateHostModel(model, { _tag: "ShowRiskyApprovalBeat", nowMs: model.nowMs || Date.now() })
        return model
      }
      if (parsed.kind === "command") return runCommand(model, parsed.command)
      if (parsed.kind === "swap_intent") {
        const withAmount = parsed.amountEth ? { ...model, swapAmountEth: parsed.amountEth } : model
        return updateHostModel(withAmount, { _tag: "AskToSwap", promptText: parsed.text })
      }
      if (parsed.kind === "stax_uri") {
        if (parsed.uri === "tip-jar") return updateHostModel(model, { _tag: "CreateLocalTipJar" })
        return updateHostModel(model, { _tag: "AskToSwap", promptText: `Open ${parsed.uri}` })
      }
      if (parsed.kind === "address" || parsed.kind === "tx_hash") {
        const stream = activeStream(model)
        const withUser = withActiveStream(
          { ...model, composerDraft: "" },
          [...stream, { id: `u-${stream.length + 1}`, role: "user", text: model.composerDraft.trim() }],
        )
        return runCommand(withUser, "/activity")
      }
      const stream = activeStream(model)
      const withUser = withActiveStream(
        { ...model, composerDraft: "", commandPaletteOpen: false },
        [...stream, { id: `u-${stream.length + 1}`, role: "user", text: parsed.text }],
      )
      if (model.agentConnected) {
        return { ...withUser, agentTyping: true, agentStreamingId: "", agentStreamingText: "" }
      }
      return appendSystemLine(
        withUser,
        "No agent is connected, so Stax cannot answer freeform questions. Ask to swap, open an address, or pair your coding agent with /connect or /build.",
      )
    }

    case "ExecuteSlashCommand":
      return runCommand(model, msg.command)

    case "SetCommandPalette":
      return {
        ...model,
        commandPaletteOpen: msg.open,
        commandQuery: msg.query,
        commandIndex: 0,
      }

    case "ToggleMcpSheet":
      return {
        ...model,
        mcpSheetOpen: false,
        composerSheet: msg.open ? "agent" : model.composerSheet === "agent" ? "none" : model.composerSheet,
      }

    case "UpdateGreenfield":
      return { ...model, greenfield: msg.status }

    case "ShowToastIfSlow":
      if (msg.elapsedMs < TOAST_THRESHOLD_MS) return model
      return { ...model, toastMessage: msg.message }

    case "DismissToast":
      return { ...model, toastMessage: "" }

    case "DismissOverlay":
      if (model.commandPaletteOpen) {
        return {
          ...model,
          commandPaletteOpen: false,
          commandQuery: "",
          composerDraft: model.composerDraft === "/" ? "" : model.composerDraft,
        }
      }
      if (model.composerSheet !== "none") {
        return { ...model, composerSheet: "none", lastPolicyError: "" }
      }
      if (model.walletDrawerOpen) {
        return updateHostModel(model, { _tag: "CancelWalletTx" })
      }
      if (model.mcpSheetOpen) {
        return { ...model, mcpSheetOpen: false }
      }
      if (model.frames.some((f) => f.proofOpen)) {
        return { ...model, frames: model.frames.map((f) => ({ ...f, proofOpen: false })) }
      }
      if (model.maximizedFrameId) {
        return { ...model, maximizedFrameId: null, stageRailOpen: false }
      }
      return model
  }
}
