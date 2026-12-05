import { Schema } from "effect"
import { UiSchema } from "@effect/ui"

export const TOAST_THRESHOLD_MS = 300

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

export const EmbeddedFrameSchema = Schema.Struct({
  id: Schema.String,
  mountKey: Schema.String,
  kind: Schema.Literals(["app", "explorer", "wallet-sim", "greenfield", "mcp"]),
  title: Schema.String,
  uri: Schema.String,
})
export type EmbeddedFrame = typeof EmbeddedFrameSchema.Type

export const ChatEntrySchema = Schema.Struct({
  id: Schema.String,
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String,
  cardFrameId: Schema.optional(Schema.String),
})
export type ChatEntry = typeof ChatEntrySchema.Type

export const PendingSimulationSchema = Schema.Struct({
  receiptId: Schema.String,
  to: Schema.String,
  valueEth: Schema.String,
  gasUsed: Schema.String,
  succeeded: Schema.Boolean,
})
export type PendingSimulation = typeof PendingSimulationSchema.Type

export const GreenfieldStatusSchema = Schema.Struct({
  appName: Schema.String,
  phase: Schema.Literals(["idle", "planning", "sealing", "verified"]),
  completedSteps: Schema.Number,
  totalSteps: Schema.Number,
})
export type GreenfieldStatus = typeof GreenfieldStatusSchema.Type

export const HostModelSchema = Schema.Struct({
  mode: HostModeSchema,
  theme: ThemeModeSchema,
  addressBar: Schema.String,
  integrityStatus: IntegrityStatusSchema,
  verifiedDigest: Schema.String,
  integrityBlockReason: Schema.String,
  explorerHeadBlock: Schema.String,
  walletDrawerOpen: Schema.Boolean,
  pendingSimulation: Schema.NullOr(PendingSimulationSchema),
  lastApprovedReceiptId: Schema.String,
  frames: Schema.Array(EmbeddedFrameSchema),
  maximizedFrameId: Schema.NullOr(Schema.String),
  chat: Schema.Array(ChatEntrySchema),
  commandPaletteOpen: Schema.Boolean,
  commandQuery: Schema.String,
  mcpSheetOpen: Schema.Boolean,
  mcpEndpoint: Schema.String,
  greenfield: GreenfieldStatusSchema,
  toastMessage: Schema.String,
  lastPolicyError: Schema.String,
})
export type HostModel = typeof HostModelSchema.Type

export const SLASH_COMMANDS = [
  { command: "/open", description: "Navigate to a stax:// verified app URI" },
  { command: "/explore", description: "Open local-first Base Explorer pane" },
  { command: "/simulate", description: "Simulate transaction on local ZEVM fork before sign" },
  { command: "/greenfield", description: "Start a new Greenfield Stax app workflow" },
  { command: "/mcp", description: "Open Code-Mode MCP connection sheet" },
  { command: "/theme", description: "Toggle Paper Light / Slate-Ink Dark theme" },
] as const

export const HostMsg = UiSchema.TaggedEnum({
  SetMode: { mode: HostModeSchema },
  ToggleTheme: {},
  NavigateStaxUri: { uri: Schema.String },
  IntegrityVerified: { uri: Schema.String, digest: Schema.String },
  IntegrityBlocked: { uri: Schema.String, reason: Schema.String },
  OpenWalletDrawer: { simulation: PendingSimulationSchema },
  ApproveWalletTx: { trigger: Schema.Literals(["user", "agent"]) },
  OpenFrame: { frame: EmbeddedFrameSchema },
  MaximizeFrame: { frameId: Schema.String, trigger: Schema.Literals(["user", "agent"]) },
  MinimizeFrame: { trigger: Schema.Literals(["user", "agent"]) },
  AppendChat: { entry: ChatEntrySchema },
  SetCommandPalette: { open: Schema.Boolean, query: Schema.String },
  ToggleMcpSheet: { open: Schema.Boolean },
  UpdateGreenfield: { status: GreenfieldStatusSchema },
  ShowToastIfSlow: { elapsedMs: Schema.Number, message: Schema.String },
})

export type HostMessage = typeof HostMsg.Type

export function initialHostModel(platformOrigin = "https://stack.tevm.sh"): HostModel {
  return {
    mode: "normal",
    theme: "paper-light",
    addressBar: "stax://0x1111111111111111111111111111111111111111/stax-host@0.1.0",
    integrityStatus: "idle",
    verifiedDigest: "",
    integrityBlockReason: "",
    explorerHeadBlock: "25000000",
    walletDrawerOpen: false,
    pendingSimulation: null,
    lastApprovedReceiptId: "",
    frames: [
      {
        id: "explorer-main",
        mountKey: "mount:explorer-main",
        kind: "explorer",
        title: "Base Local-First Explorer",
        uri: "stax://0x1111111111111111111111111111111111111111/explorer@0.1.0",
      },
    ],
    maximizedFrameId: null,
    chat: [
      {
        id: "msg-welcome",
        role: "system",
        text: "Stax Creator Mode ready. Type / for commands or connect an agent via Code-Mode MCP.",
      },
    ],
    commandPaletteOpen: false,
    commandQuery: "",
    mcpSheetOpen: false,
    mcpEndpoint: `${platformOrigin}/api/mcp`,
    greenfield: {
      appName: "stax-starter",
      phase: "idle",
      completedSteps: 0,
      totalSteps: 4,
    },
    toastMessage: "",
    lastPolicyError: "",
  }
}

/**
 * Pure state transition function implementing Stax Host invariants:
 * - Hard-fail integrity block screen clears verified state and displays error immediately.
 * - `MaximizeFrame`, `MinimizeFrame`, and `ApproveWalletTx` are strictly `personOnly`:
 *   agent triggers are rejected without mutating frames or approving transactions.
 * - Maximizing or minimizing NEVER remounts frames (`frames` and each `mountKey` stay intact).
 * - Toasts suppress noise below `TOAST_THRESHOLD_MS` (300ms).
 */
export function updateHostModel(model: HostModel, msg: HostMessage): HostModel {
  switch (msg._tag) {
    case "SetMode":
      return { ...model, mode: msg.mode, lastPolicyError: "" }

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
      }

    case "OpenWalletDrawer":
      return {
        ...model,
        walletDrawerOpen: true,
        pendingSimulation: msg.simulation,
      }

    case "ApproveWalletTx":
      if (msg.trigger === "agent") {
        return {
          ...model,
          lastPolicyError: "PersonOnlyViolationError: wallet/approve cannot be triggered by agent",
        }
      }
      if (!model.pendingSimulation || !model.pendingSimulation.succeeded) {
        return {
          ...model,
          lastPolicyError: "SimulationRequiredError: cannot approve without succeeded ZEVM simulation",
        }
      }
      return {
        ...model,
        walletDrawerOpen: false,
        lastApprovedReceiptId: model.pendingSimulation.receiptId,
        pendingSimulation: null,
        lastPolicyError: "",
      }

    case "OpenFrame":
      if (model.frames.some((f) => f.id === msg.frame.id)) {
        return model
      }
      return {
        ...model,
        frames: [...model.frames, msg.frame],
      }

    case "MaximizeFrame":
      if (msg.trigger === "agent") {
        return {
          ...model,
          lastPolicyError: "PersonOnlyViolationError: view/maximize cannot be triggered by agent",
        }
      }
      if (!model.frames.some((f) => f.id === msg.frameId)) {
        return {
          ...model,
          lastPolicyError: `FrameNotFound: ${msg.frameId}`,
        }
      }
      // Preserves `model.frames` reference & mountKeys verbatim -> zero remount!
      return {
        ...model,
        maximizedFrameId: msg.frameId,
        lastPolicyError: "",
      }

    case "MinimizeFrame":
      if (msg.trigger === "agent") {
        return {
          ...model,
          lastPolicyError: "PersonOnlyViolationError: view/minimize cannot be triggered by agent",
        }
      }
      return {
        ...model,
        maximizedFrameId: null,
        lastPolicyError: "",
      }

    case "AppendChat":
      return {
        ...model,
        chat: [...model.chat, msg.entry],
      }

    case "SetCommandPalette":
      return {
        ...model,
        commandPaletteOpen: msg.open,
        commandQuery: msg.query,
      }

    case "ToggleMcpSheet":
      return {
        ...model,
        mcpSheetOpen: msg.open,
      }

    case "UpdateGreenfield":
      return {
        ...model,
        greenfield: msg.status,
      }

    case "ShowToastIfSlow":
      if (msg.elapsedMs < TOAST_THRESHOLD_MS) {
        return model
      }
      return {
        ...model,
        toastMessage: msg.message,
      }
  }
}
