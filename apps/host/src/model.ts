import { Schema } from "effect"
import { UiSchema } from "@effect/ui"
import {
  INITIAL_PRACTICE_POOL,
  formatMicroToUsdc,
  formatWeiToEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
} from "./practice.ts"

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

export const ThemeModeSchema = Schema.Literals(["paper-light", "paper-dark"])
export type ThemeMode = typeof ThemeModeSchema.Type

export const IntegrityStatusSchema = Schema.Literals(["idle", "verified", "blocked"])
export type IntegrityStatus = typeof IntegrityStatusSchema.Type

export const FirstRunStepSchema = Schema.Literals(["fresh", "opened", "swapped", "refused", "done"])
export type FirstRunStep = typeof FirstRunStepSchema.Type

export const McpClientSchema = Schema.Literals(["claude", "codex", "antigravity", "cli"])
export type McpClient = typeof McpClientSchema.Type

export const EmbeddedFrameSchema = Schema.Struct({
  id: Schema.String,
  mountKey: Schema.String,
  kind: Schema.Literals(["app", "explorer", "wallet-sim", "greenfield", "mcp", "tip-jar", "activity", "settings"]),
  title: Schema.String,
  uri: Schema.String,
  collapsed: Schema.optional(Schema.Boolean),
  lastSummary: Schema.optional(Schema.String),
  verifiedFromChain: Schema.optional(Schema.Boolean),
  versionLabel: Schema.optional(Schema.String),
  proofOpen: Schema.optional(Schema.Boolean),
})
export type EmbeddedFrame = typeof EmbeddedFrameSchema.Type

export const ChatEntrySchema = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant", "system", "agent"]),
  text: Schema.String,
  tone: Schema.optional(Schema.Literals(["plain", "danger"])),
  agentName: Schema.optional(Schema.String),
  cardFrameId: Schema.optional(Schema.String),
  detailsText: Schema.optional(Schema.String),
  matchedPreview: Schema.optional(Schema.Boolean),
})
export type ChatEntry = typeof ChatEntrySchema.Type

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
})
export type PendingSimulation = typeof PendingSimulationSchema.Type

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

export const HostModelSchema = Schema.Struct({
  mode: HostModeSchema,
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
  agentConnected: Schema.Boolean,
  agentName: Schema.String,
  projectName: Schema.String,
  greenfield: GreenfieldStatusSchema,
  toastMessage: Schema.String,
  lastPolicyError: Schema.String,
  nowMs: Schema.Number,
})
export type HostModel = typeof HostModelSchema.Type

export const SLASH_COMMANDS = [
  { command: "/practice", description: "Try a swap with practice money" },
  { command: "/build", description: "Connect your coding agent to build an app" },
  { command: "/new tip-jar", description: "Create a local starter app right here" },
  { command: "/activity", description: "See your transactions from this session" },
  { command: "/browser", description: "Return to the browser conversation" },
  { command: "/theme", description: "Switch between Paper and Night" },
  { command: "/about", description: "Version, security model, and audit report" },
] as const

export const HostEvent = UiSchema.TaggedEnum({
  RequestedSwapPreview: { amountEth: Schema.String, isTip: Schema.Boolean },
  RequestedSignActivePreview: { trigger: Schema.Literals(["user", "agent"]) },
  RequestedCopyMcp: { command: Schema.String },
  RequestedHostReverify: {},
})

export type HostEventMessage = typeof HostEvent.Type

export const HostMsg = UiSchema.TaggedEnum({
  SetMode: { mode: HostModeSchema },
  ToggleTheme: {},
  NavigateStaxUri: { uri: Schema.String },
  IntegrityVerified: { uri: Schema.String, digest: Schema.String },
  IntegrityBlocked: { uri: Schema.String, reason: Schema.String },
  StartPractice: {},
  UpdateSwapInput: { amountEth: Schema.String },
  UpdateTipInput: { amountEth: Schema.String },
  RequestSwapPreview: { isTip: Schema.optional(Schema.Boolean) },
  RequestSignActivePreview: { trigger: Schema.Literals(["user", "agent"]) },
  RequestCopyMcp: {},
  RequestHostReverify: {},
  OpenWalletDrawer: { simulation: PendingSimulationSchema },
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
  readonly kind: "start" | "risk" | "build" | "copy" | "publish"
}

export function deriveRecommendation(model: HostModel): Recommendation | null {
  if (model.integrityStatus === "blocked") return null
  if (model.mode === "normal") {
    if (model.firstRun === "fresh") {
      return {
        leadText: "Try it with practice money.",
        buttonLabel: "Start",
        command: "/practice",
        kind: "start",
      }
    }
    if (model.firstRun === "swapped") {
      return {
        leadText: "Now see one you should refuse.",
        buttonLabel: "Show me",
        command: "/refuse-demo",
        kind: "risk",
      }
    }
    if (model.firstRun === "refused") {
      return {
        leadText: "That app is 180 lines. Your coding agent can build one here.",
        buttonLabel: "Build an app",
        command: "/build",
        kind: "build",
      }
    }
    return null
  }
  if (!model.projectName) {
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
  | { readonly kind: "freeform"; readonly text: string }

/** Deterministic input parser — zero keyword-matching heuristics. */
export function resolveInput(raw: string): ResolvedInput {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: "empty" }
  if (trimmed.startsWith("/")) return { kind: "command", command: trimmed }
  if (trimmed.startsWith("stax://") || trimmed === "swap.stax.eth" || trimmed === "tip-jar") {
    return { kind: "stax_uri", uri: trimmed }
  }
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return { kind: "tx_hash", hash: trimmed }
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return { kind: "address", address: trimmed }
  return { kind: "freeform", text: trimmed }
}

export function getFilteredCommands(query: string) {
  const q = query.trim().toLowerCase()
  if (!q || q === "/") return SLASH_COMMANDS
  return SLASH_COMMANDS.filter(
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

export function formatMcpCommand(client: McpClient, endpoint: string): string {
  switch (client) {
    case "claude":
      return `claude mcp add stax --transport http ${endpoint}`
    case "codex":
      return `codex mcp add stax --url ${endpoint}`
    case "antigravity":
      return `agy mcp add stax ${endpoint}`
    case "cli":
      return `bunx stax mcp --endpoint ${endpoint}`
  }
}

export function initialHostModel(platformOrigin = "https://stack.tevm.sh"): HostModel {
  return {
    mode: "normal",
    theme: "paper-light",
    firstRun: "fresh",
    addressBar: "swap.stax.eth",
    integrityStatus: "idle",
    verifiedDigest: "",
    integrityBlockReason: "",
    explorerHeadBlock: "25000000",
    walletActive: false,
    walletLabel: "Practice",
    ethBalanceWeiStr: "1000000000000000000",
    usdcBalanceMicroStr: "0",
    poolEthReserveWeiStr: INITIAL_PRACTICE_POOL.ethReserveWei.toString(),
    poolUsdcReserveMicroStr: INITIAL_PRACTICE_POOL.usdcReserveMicro.toString(),
    swapAmountEth: "0.1",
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
    agentConnected: false,
    agentName: "",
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

/** One live view at a time: opening a view collapses earlier views into 40px single-line stubs. */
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
  const cmd = rawCommand.trim().toLowerCase()
  const base: HostModel = {
    ...model,
    composerDraft: "",
    commandPaletteOpen: false,
    commandQuery: "",
    commandIndex: 0,
    lastPolicyError: "",
  }
  if (cmd === "/practice" || cmd === "/swap" || cmd.startsWith("/open")) {
    return updateHostModel(base, { _tag: "StartPractice" })
  }
  if (cmd === "/theme") {
    return updateHostModel(base, { _tag: "ToggleTheme" })
  }
  if (cmd === "/browser") {
    return { ...base, mode: "normal", maximizedFrameId: null }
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
        versionLabel: "local",
      }
      return appendSystemLine(
        { ...next, frames: openSingleView(next.frames, mcpFrame) },
        "Paste this into Claude Code, Codex, or any agent that speaks MCP.",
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
    if (alreadyInChat) {
      return { ...base, mode: "normal", frames: updatedFrames }
    }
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
      "Stax local-first Ethereum host. Runs apps against a local copy of Base and simulates transactions before signing. Full verification audit is at /audit/report.html.",
    )
  }
  if (cmd === "/publish") {
    return updateHostModel(base, { _tag: "RequestPublishReview", nowMs: base.nowMs || Date.now() })
  }
  return appendSystemLine(base, `Unknown command "${rawCommand.trim()}". Type / to see available commands.`)
}

export function isRiskyApproval(sim: PendingSimulation | null): boolean {
  if (!sim) return false
  return sim.kind === "risky-approval" || sim.kind === "publish" || sim.funds === "real"
}

/**
 * Pure state transition function enforcing Stax Host invariants:
 * - Fail-closed verification: ONLY `IntegrityVerified` may enter `verified`.
 * - Hard-fail integrity block clears verified state with zero bypasses.
 * - `MaximizeFrame`, `MinimizeFrame`, and `ApproveWalletTx` are strictly `personOnly`.
 * - Risky/real-funds/publish approvals require deliberate chord (`forceChord`) after 600ms arm delay.
 * - Maximizing or minimizing NEVER remounts frames (`frames` array & `mountKey` stay intact).
 * - Toasts suppress noise below `TOAST_THRESHOLD_MS` (300ms).
 */
export function updateHostModel(model: HostModel, msg: HostMessage): HostModel {
  switch (msg._tag) {
    case "SetMode": {
      if (msg.mode === "creator" && model.creatorChat.length === 0) {
        return runCommand(model, "/build")
      }
      return { ...model, mode: msg.mode, maximizedFrameId: null, lastPolicyError: "" }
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
      }

    case "StartPractice": {
      const swapFrame: EmbeddedFrame = {
        id: "swap-main",
        mountKey: "mount:swap-main",
        kind: "app",
        title: "Swap",
        uri: "swap.stax.eth",
        collapsed: false,
        verifiedFromChain: false,
        versionLabel: "practice",
      }
      const nextFrames = openSingleView(model.frames, swapFrame)
      const hasSwap = model.chat.some((e) => e.cardFrameId === "swap-main")
      const nextBase: HostModel = {
        ...model,
        mode: "normal",
        walletActive: true,
        firstRun: model.firstRun === "fresh" ? "opened" : model.firstRun,
        frames: nextFrames,
        composerDraft: "",
        commandPaletteOpen: false,
        commandQuery: "",
        lastPolicyError: "",
      }
      if (hasSwap) return nextBase
      return appendSystemLine(
        nextBase,
        `Practice wallet ready. It holds ${formatWeiToEth(BigInt(model.ethBalanceWeiStr))} ETH and exists only on this computer.`,
        { cardFrameId: "swap-main" },
      )
    }

    case "UpdateSwapInput":
      return {
        ...model,
        swapAmountEth: msg.amountEth,
        // Editing immediately invalidates any open stale preview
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
    case "RequestCopyMcp":
      return { ...model, lastPolicyError: "" }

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
        pendingSimulation: msg.simulation,
        commandPaletteOpen: false,
        lastPolicyError: "",
      }

    case "ShowRiskyApprovalBeat":
      return {
        ...model,
        walletDrawerOpen: true,
        commandPaletteOpen: false,
        lastPolicyError: "",
        pendingSimulation: {
          receiptId: "risk-demo-1",
          to: "0x3f91a04c8b201e77d41c92a1e8f0043b9a2c",
          valueEth: "0",
          gasUsed: "46,210",
          succeeded: true,
          funds: "practice",
          kind: "risky-approval",
          warningText: "This lets 0x3f...9a2c take all of your USDC at any time. You receive nothing.",
          provenanceLine: "Ran on this computer before signing.",
          armedAtMs: msg.nowMs,
        },
      }

    case "RequestPublishReview":
      return {
        ...model,
        walletDrawerOpen: true,
        commandPaletteOpen: false,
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
          { ...cleared, firstRun: model.firstRun === "swapped" ? "refused" : model.firstRun },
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
          `Prepared ${baseApproved.projectName || "tip-jar"} 0.1.0 for Base publication (local practice mode).`,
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
      const nextFrames = model.frames.map((f) =>
        f.id === (msg.isTip ? "tip-jar-main" : "swap-main") ? { ...f, lastSummary: summary } : f,
      )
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
        firstRun: !msg.isTip && (model.firstRun === "fresh" || model.firstRun === "opened") ? "swapped" : model.firstRun,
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
        "Created tip-jar locally against your practice wallet. Try sending a practice tip, or expand with Cmd+E.",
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
      return {
        ...model,
        maximizedFrameId: msg.frameId,
        stageRailOpen: model.mode === "creator",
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
      const filtered = getFilteredCommands(model.commandQuery)
      if (filtered.length === 0) return model
      const nextIdx = (model.commandIndex + msg.delta + filtered.length) % filtered.length
      return { ...model, commandIndex: nextIdx }
    }

    case "SubmitComposer": {
      if (model.commandPaletteOpen) {
        const filtered = getFilteredCommands(model.commandQuery)
        const picked = filtered[model.commandIndex] ?? filtered[0]
        if (picked) return runCommand(model, picked.command)
      }
      const parsed = resolveInput(model.composerDraft)
      if (parsed.kind === "empty") {
        const rec = deriveRecommendation(model)
        if (!rec) return model
        if (rec.kind === "start") return runCommand(model, rec.command)
        if (rec.kind === "build") return runCommand(model, "/build")
        if (rec.kind === "risk") return updateHostModel(model, { _tag: "ShowRiskyApprovalBeat", nowMs: model.nowMs || Date.now() })
        if (rec.kind === "copy") return updateHostModel(model, { _tag: "MarkMcpCopied" })
        if (rec.kind === "publish") return updateHostModel(model, { _tag: "RequestPublishReview", nowMs: model.nowMs || Date.now() })
        return model
      }
      if (parsed.kind === "command") return runCommand(model, parsed.command)
      if (parsed.kind === "stax_uri") {
        if (parsed.uri === "tip-jar") return updateHostModel(model, { _tag: "CreateLocalTipJar" })
        return updateHostModel(model, { _tag: "StartPractice" })
      }
      if (parsed.kind === "address" || parsed.kind === "tx_hash") {
        const stream = activeStream(model)
        const withUser = withActiveStream(
          { ...model, composerDraft: "" },
          [...stream, { id: `u-${stream.length + 1}`, role: "user", text: model.composerDraft.trim() }],
        )
        return runCommand(withUser, "/activity")
      }
      // Honest response when no agent is connected (zero fake chatbot replies!)
      const stream = activeStream(model)
      const withUser = withActiveStream(
        { ...model, composerDraft: "", commandPaletteOpen: false },
        [...stream, { id: `u-${stream.length + 1}`, role: "user", text: parsed.text }],
      )
      return appendSystemLine(
        withUser,
        "No agent is connected, so Stax cannot answer freeform questions. It can open apps, addresses, or transactions, or pair your coding agent with /build.",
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
      return { ...model, mcpSheetOpen: msg.open }

    case "UpdateGreenfield":
      return { ...model, greenfield: msg.status }

    case "ShowToastIfSlow":
      if (msg.elapsedMs < TOAST_THRESHOLD_MS) return model
      return { ...model, toastMessage: msg.message }

    case "DismissToast":
      return { ...model, toastMessage: "" }

    case "DismissOverlay":
      if (model.commandPaletteOpen) {
        return { ...model, commandPaletteOpen: false, commandQuery: "", composerDraft: model.composerDraft === "/" ? "" : model.composerDraft }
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
