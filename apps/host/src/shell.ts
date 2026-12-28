import { Mount, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect } from "effect"
import { sanitizeAppSlug } from "./jit-helpers.ts"
import {
  HostEvent,
  HostModelSchema,
  HostMsg,
  deriveRecommendation,
  formatMcpCommand,
  getFilteredCommands,
  resolveInput,
  updateHostModel,
  type EmbeddedFrame,
  type HostMessage,
  type HostModel,
} from "./model.ts"
import { formatWeiToEth } from "./practice-math.ts"

type H = Html.H<HostMessage>

export interface InteractiveViews {
  renderAgentTurn(h: H, name: string, text: string, streaming: boolean): View.Input<HostMessage, never>
  renderFrameShell(h: H, model: HostModel, frame: EmbeddedFrame, hasExternalPrimary: boolean): View.Input<HostMessage, never>
  renderComposerSheet(h: H, model: HostModel): View.Input<HostMessage, never>
}

// The mount survives network changes and ends when the sheet leaves the dock.
export const NetworkSheetFocus = Mount.make("NetworkSheetFocus", {}, (sheet: HTMLElement) =>
  Effect.callback<never>(() => {
    const shell = sheet.closest(".stax-shell")
    sheet.querySelector<HTMLButtonElement>("button:enabled")?.focus()
    return Effect.sync(() => {
      // Let the closing render remove inert and replace any changed wallet chip.
      queueMicrotask(() => {
        if (!shell?.querySelector('[role="dialog"]')) {
          shell?.querySelector<HTMLButtonElement>("[data-wallet-chip]")?.focus()
        }
      })
    })
  }),
)

const ComposerInputRef = Html.ref("StaxComposerInput", "input")

const AGENT_QUICK_PROMPTS = [
  "Swap 0.1 ETH for USDC",
  "Simulate a risky USDC approval",
  "What chain ID is Base?",
] as const

function renderComposerDock(h: H, model: HostModel, dockedBottom: boolean, views: InteractiveViews) {
  const filtered = getFilteredCommands(model.commandQuery, model.savedApps)
  const activeSheet = (model.walletDrawerOpen && model.pendingSimulation) || model.composerSheet !== "none"
    ? views.renderComposerSheet(h, model)
    : null
  const activeRec = deriveRecommendation(model)
  const stream = model.mode === "normal" ? model.chat : model.creatorChat
  const sentUserTexts = new Set(
    stream.filter((e) => e.role === "user").map((e) => e.text.trim().toLowerCase()),
  )
  const remainingQuickPrompts = AGENT_QUICK_PROMPTS.filter(
    (p) => !sentUserTexts.has(p.trim().toLowerCase()),
  )
  const showQuickChips =
    dockedBottom &&
    !activeSheet &&
    !model.commandPaletteOpen &&
    model.agentConnected &&
    !model.agentTyping &&
    model.composerDraft.trim() === "" &&
    remainingQuickPrompts.length > 0
  const showEnterHint = model.composerDraft.trim() !== "" || activeRec === null

  return h.div
    .class("stax-composer-dock")
    .attr("data-docked", dockedBottom ? "bottom" : "inline")
    .children(
      h.div.class("stax-composer-inner").children(
        ...(activeSheet
          ? [activeSheet]
          : [
              ...(model.commandPaletteOpen
                ? [
                    h.div
                      .class("stax-cmd-menu", "stax-command-palette")
                      .attr("role", "listbox")
                      .attr("aria-label", "Commands")
                      .children(
                        ...filtered.map((c, idx) =>
                          h.button
                            .class("stax-cmd-option")
                            .attr("type", "button")
                            .attr("role", "option")
                            .attr("aria-selected", idx === model.commandIndex ? "true" : "false")
                            .attr("data-slash-cmd", c.command)
                            .on("click", HostMsg.ExecuteSlashCommand({ command: c.command }))
                            .children(
                              h.span.class("stax-mono").children(c.command),
                              h.span.class("stax-row-label").children(c.description),
                            ),
                        ),
                      ),
                  ]
                : []),
              ...(showQuickChips
                ? [
                    h.div.class("stax-quick-chips").attr("data-agent-quick-chips", "").children(
                      ...remainingQuickPrompts.map((prompt) =>
                        h.button
                          .class("stax-quick-chip")
                          .attr("type", "button")
                          .on("click", HostMsg.SendQuickAgentPrompt({ text: prompt }))
                          .children(prompt),
                      ),
                    ),
                  ]
                : []),
              h.form.class("stax-composer-box").on("submit", HostMsg.SubmitComposer()).children(
                h.input
                  .ref(ComposerInputRef)
                  .class("stax-composer-input")
                  .attr("type", "text")
                  .attr("name", "composer")
                  .attr("aria-label", "Ask anything, or type /")
                  .attr(
                    "placeholder",
                    model.agentConnected
                      ? `Message ${model.agentName}, ask to swap, or type /`
                      : model.mode === "creator"
                        ? "Paste an address, or type / for commands"
                        : "Ask anything, or type /",
                  )
                  .value(model.composerDraft)
                  .on("input", ({ value }) => HostMsg.UpdateComposerDraft({ value })),
                ...(model.agentTyping
                  ? [
                      h.button
                        .class("stax-composer-stop")
                        .attr("type", "button")
                        .attr("data-stop-agent", "")
                        .on("click", HostMsg.RequestStopAgent())
                        .children("Stop", h.span.class("stax-keyhint").children("esc")),
                    ]
                  : [
                      h.span.class("stax-composer-hints").attr("aria-hidden", "true").children(
                        h.span.class("stax-keyhint").children("/"),
                        ...(showEnterHint ? [h.span.class("stax-keyhint").children("\u21b5")] : []),
                      ),
                    ]),
              ),
            ]),
      ),
    )
}

export const makeHostComponent = (views: InteractiveViews) => Html.component({
  name: "StaxHost",
  props: HostModelSchema,
  model: HostModelSchema,
  message: HostMsg,
  events: HostEvent,
}).make({
  init: ($) => $.set($.props),
  update: {
    SetMode: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleTheme: ($, payload) => $.set(updateHostModel($.model, payload)),
    NavigateStaxUri: ($, payload) => $.set(updateHostModel($.model, payload)),
    IntegrityVerified: ($, payload) => $.set(updateHostModel($.model, payload)),
    IntegrityBlocked: ($, payload) => $.set(updateHostModel($.model, payload)),
    AskToSwap: ($, payload) => $.set(updateHostModel($.model, payload)),
    StartPractice: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestInstallPublishedSwap: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedInstallPublishedSwap()),
    PublishedSwapInstalled: ($, payload) => $.set(updateHostModel($.model, payload)),
    BuildCustomSwapJit: ($, payload) => $.set(updateHostModel($.model, payload)),
    SetCustomSlippageBps: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleCustomSource: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenSaveAppSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenShareAppSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenNetworkSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    SetNetwork: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestTestnetFaucet: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedTestnetFaucet()),
    TestnetFaucetApplied: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestTestnetReset: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedTestnetReset()),
    TestnetResetApplied: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateCustomAppNameDraft: ($, payload) => $.set(updateHostModel($.model, payload)),
    SubmitSaveCustomApp: ($, payload) => {
      const slug = sanitizeAppSlug($.model.customAppNameDraft)
      const makeShareable = payload.makeShareable === true || $.model.composerSheet === "share-app"
      return $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedSaveCustomApp({
          slug,
          slippageBps: $.model.customSlippageBps,
          defaultAmountEth: $.model.swapAmountEth || "0.1",
          makeShareable,
        }),
      )
    },
    CustomAppSealed: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenSavedApp: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenVerifiedSharedApp: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestCopyShareLink: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedCopyText({ text: payload.shareUrl, kind: "share" }),
      ),
    MarkShareCopied: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateSwapInput: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateTipInput: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestSwapPreview: ($, payload) => {
      const isTip = payload.isTip === true
      const amountEth = isTip ? $.model.tipAmountEth : $.model.swapAmountEth
      return $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedSwapPreview({
          amountEth,
          isTip,
          network: $.model.network,
          slippageBps: $.model.customSlippageBps,
        }),
      )
    },
    ToggleApprovalTrace: ($, payload) => $.set(updateHostModel($.model, payload)),
    SelectApprovalTraceTab: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateResimDraft: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestResimulateActivePreview: ($) => {
      const sim = $.model.pendingSimulation
      if (!sim) return $.set($.model)
      return $.set($.model).emit(
        HostEvent.RequestedResimulateActivePreview({
          amountEth: sim.resimValueDraft ?? sim.valueEth,
          slippageBps: $.model.customSlippageBps,
          gasLimit: sim.resimGasDraft ?? "185000",
          fromBalanceEth: sim.resimBalanceDraft ?? "",
          blockNumber: sim.resimBlockDraft ?? "",
          calldata: sim.resimCalldataDraft ?? "",
          network: $.model.network,
        }),
      )
    },
    OpenTraceInSimulator: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenSimulatorWorkbench: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedRunSimulator({
          to: s.to,
          calldata: s.calldata,
          valueEth: s.valueEth,
          gasLimit: s.gasLimit,
          fromBalanceEth: s.fromBalanceEth,
          blockNumber: s.blockNumber,
          signatureHint: s.signature,
          customBytecode: s.bytecodeInput,
        }),
      )
    },
    SelectSimulatorPreset: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedRunSimulator({
          to: s.to,
          calldata: s.calldata,
          valueEth: s.valueEth,
          gasLimit: s.gasLimit,
          fromBalanceEth: s.fromBalanceEth,
          blockNumber: s.blockNumber,
          signatureHint: s.signature,
          customBytecode: s.bytecodeInput,
        }),
      )
    },
    UpdateSimulatorField: ($, payload) => $.set(updateHostModel($.model, payload)),
    SelectSimulatorTab: ($, payload) => $.set(updateHostModel($.model, payload)),
    SimUi: ($, payload) => $.set(updateHostModel($.model, payload)),
    ApplyRevertFix: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedRunSimulator({
          to: s.to,
          calldata: s.calldata,
          valueEth: s.valueEth,
          gasLimit: s.gasLimit,
          fromBalanceEth: s.fromBalanceEth,
          blockNumber: s.blockNumber,
          signatureHint: s.signature,
          customBytecode: s.bytecodeInput,
        }),
      )
    },
    AskAgentAboutTrace: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const stream = nextModel.mode === "normal" ? nextModel.chat : nextModel.creatorChat
      const lastEntry = stream.at(-1)
      if ($.model.agentConnected && lastEntry?.role === "user") {
        return $.set(nextModel).emit(HostEvent.RequestedSendAgentMessage({ text: lastEntry.text }))
      }
      return $.set(nextModel)
    },
    SendQuickAgentPrompt: ($, payload) => {
      const trimmed = payload.text.trim()
      if (/simulate a risky/i.test(trimmed)) {
        const nextModel = updateHostModel($.model, { _tag: "OpenSimulatorWorkbench", preset: "risky-approve" })
        const s = nextModel.simulator
        return $.set(nextModel).emit(
          HostEvent.RequestedRunSimulator({
            to: s.to,
            calldata: s.calldata,
            valueEth: s.valueEth,
            gasLimit: s.gasLimit,
            fromBalanceEth: s.fromBalanceEth,
            blockNumber: s.blockNumber,
            signatureHint: s.signature,
            customBytecode: s.bytecodeInput,
          }),
        )
      }
      const parsed = resolveInput(trimmed)
      const nextModel = updateHostModel($.model, payload)
      if (parsed.kind === "freeform" && $.model.agentConnected) {
        return $.set(nextModel).emit(HostEvent.RequestedSendAgentMessage({ text: parsed.text }))
      }
      return $.set(nextModel)
    },
    ApplySimulatorWhatIf: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedRunSimulator({
          to: s.to,
          calldata: s.calldata,
          valueEth: s.valueEth,
          gasLimit: s.gasLimit,
          fromBalanceEth: s.fromBalanceEth,
          blockNumber: s.blockNumber,
          signatureHint: s.signature,
          customBytecode: s.bytecodeInput,
        }),
      )
    },
    UseWhatsAbiSelectorInEncoder: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestCopySimText: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedCopyText({ text: payload.value, kind: "sim", tag: payload.tag }),
      ),
    MarkSimCopied: ($, payload) => $.set(updateHostModel($.model, payload)),
    InteractiveViewsChanged: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestRunSimulator: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedRunSimulator({
          to: s.to,
          calldata: s.calldata,
          valueEth: s.valueEth,
          gasLimit: s.gasLimit,
          fromBalanceEth: s.fromBalanceEth,
          blockNumber: s.blockNumber,
          signatureHint: s.signature,
          customBytecode: s.bytecodeInput,
        }),
      )
    },
    SimulatorTraceReceived: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestEncodeAbi: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      return $.set(nextModel).emit(
        HostEvent.RequestedEncodeAbi({
          signature: nextModel.simulator.signature,
          argsJson: nextModel.simulator.argsJson,
        }),
      )
    },
    AbiEncodedResult: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestDecodeAbi: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedDecodeAbi({
          calldata: s.calldata,
          signature: s.signature,
          to: s.to,
          bytecode: s.bytecodeInput,
        }),
      )
    },
    AbiDecodedResult: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestWhatsAbiExtract: ($, payload) => {
      const nextModel = updateHostModel($.model, payload)
      const s = nextModel.simulator
      return $.set(nextModel).emit(
        HostEvent.RequestedWhatsAbiExtract({
          targetOrBytecode: s.bytecodeInput.trim() || s.to,
        }),
      )
    },
    WhatsAbiResultReceived: ($, payload) => $.set(updateHostModel($.model, payload)),
    SimulatorError: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenAgentSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    BridgeDetected: ($, payload) => $.set(updateHostModel($.model, payload)),
    AgentStatusUpdated: ($, payload) => $.set(updateHostModel($.model, payload)),
    AgentTypingUpdated: ($, payload) => $.set(updateHostModel($.model, payload)),
    AgentStreamDelta: ($, payload) => $.set(updateHostModel($.model, payload)),
    AgentMessageReceived: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestConnectAgent: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedConnectAgent({ client: payload.client, mode: payload.mode }),
      ),
    RequestDisconnectAgent: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedDisconnectAgent()),
    RequestStopAgent: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedStopAgent()),
    RequestSignActivePreview: ($, payload) => {
      if (payload.trigger === "agent") {
        return $.set(updateHostModel($.model, { _tag: "ApproveWalletTx", trigger: "agent" }))
      }
      return $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedSignActivePreview({ trigger: payload.trigger }),
      )
    },
    RequestCopyMcp: ($, payload) => {
      const command = formatMcpCommand($.model.mcpClient, $.model.mcpEndpoint)
      return $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedCopyText({ text: command, kind: "mcp" }),
      )
    },
    RequestHostReverify: ($, payload) =>
      $.set(updateHostModel($.model, payload)).emit(HostEvent.RequestedHostReverify()),
    OpenWalletDrawer: ($, payload) => $.set(updateHostModel($.model, payload)),
    ShowRiskyApprovalBeat: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestPublishReview: ($, payload) => $.set(updateHostModel($.model, payload)),
    CancelWalletTx: ($, payload) => $.set(updateHostModel($.model, payload)),
    ApproveWalletTx: ($, payload) => $.set(updateHostModel($.model, payload)),
    RecordSwapSettlement: ($, payload) => $.set(updateHostModel($.model, payload)),
    ReplayActivityTx: ($, payload) => $.set(updateHostModel($.model, payload)),
    SelectMcpClient: ($, payload) => $.set(updateHostModel($.model, payload)),
    MarkMcpCopied: ($, payload) => $.set(updateHostModel($.model, payload)),
    CreateLocalTipJar: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleFrameCollapsed: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleFrameProof: ($, payload) => $.set(updateHostModel($.model, payload)),
    MaximizeFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    MinimizeFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleStageRail: ($, payload) => $.set(updateHostModel($.model, payload)),
    AppendChat: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateComposerDraft: ($, payload) => $.set(updateHostModel($.model, payload)),
    MoveCommandIndex: ($, payload) => $.set(updateHostModel($.model, payload)),
    SubmitComposer: ($, payload) => {
      const rawDraft = $.model.composerDraft.trim()
      const trimmed = rawDraft.toLowerCase()
      let resolvedCmd = trimmed
      if ($.model.commandPaletteOpen) {
        const filtered = getFilteredCommands($.model.commandQuery, $.model.savedApps)
        const picked = filtered[$.model.commandIndex] ?? filtered[0]
        if (picked) resolvedCmd = picked.command.toLowerCase()
      }
      const parsed = resolveInput(rawDraft)
      const wasConnected = $.model.agentConnected
      const nextModel = updateHostModel($.model, payload)
      const next = $.set(nextModel)
      if (resolvedCmd === "/faucet") return next.emit(HostEvent.RequestedTestnetFaucet())
      if (resolvedCmd === "/reset") return next.emit(HostEvent.RequestedTestnetReset())
      if (resolvedCmd === "/simulate" || resolvedCmd === "/abi" || resolvedCmd === "/whatsabi") {
        const s = nextModel.simulator
        return next.emit(
          HostEvent.RequestedRunSimulator({
            to: s.to,
            calldata: s.calldata,
            valueEth: s.valueEth,
            gasLimit: s.gasLimit,
            fromBalanceEth: s.fromBalanceEth,
            blockNumber: s.blockNumber,
            signatureHint: s.signature,
            customBytecode: s.bytecodeInput,
          }),
        )
      }
      if (!$.model.commandPaletteOpen && parsed.kind === "freeform" && wasConnected) {
        return next.emit(HostEvent.RequestedSendAgentMessage({ text: parsed.text }))
      }
      return next
    },
    ExecuteSlashCommand: ($, payload) => {
      const cmd = payload.command.trim().toLowerCase()
      const nextModel = updateHostModel($.model, payload)
      const next = $.set(nextModel)
      if (cmd === "/faucet") return next.emit(HostEvent.RequestedTestnetFaucet())
      if (cmd === "/reset") return next.emit(HostEvent.RequestedTestnetReset())
      if (cmd === "/simulate" || cmd === "/abi" || cmd === "/whatsabi") {
        const s = nextModel.simulator
        return next.emit(
          HostEvent.RequestedRunSimulator({
            to: s.to,
            calldata: s.calldata,
            valueEth: s.valueEth,
            gasLimit: s.gasLimit,
            fromBalanceEth: s.fromBalanceEth,
            blockNumber: s.blockNumber,
            signatureHint: s.signature,
            customBytecode: s.bytecodeInput,
          }),
        )
      }
      return next
    },
    SetCommandPalette: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleMcpSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateGreenfield: ($, payload) => $.set(updateHostModel($.model, payload)),
    ShowToastIfSlow: ($, payload) => $.set(updateHostModel($.model, payload)),
    DismissToast: ($, payload) => $.set(updateHostModel($.model, payload)),
    DismissOverlay: ($, payload) => $.set(updateHostModel($.model, payload)),
  },
  view: (h, model) => {
    const stream = model.mode === "normal" ? model.chat : model.creatorChat
    const isOpening = model.mode === "normal" && stream.length === 0 && model.integrityStatus !== "blocked"
    const rec = deriveRecommendation(model)
    const frameById = new Map(model.frames.map((f) => [f.id, f]))
    const networkOpen = model.composerSheet === "network"
    const streamInert = model.walletDrawerOpen || model.composerSheet !== "none"

    return h.div
      .class("stax-shell")
      .attr("data-mode", model.mode)
      .attr("data-theme", model.theme)
      .attr("data-integrity", model.integrityStatus)
      .children(
        // Architectural 48px top bar: ONLY `stax` at Second 0; truthful network state + post-opening controls
        h.header.class("stax-topbar").attr("data-network", model.network).attr("inert", networkOpen ? "" : undefined).children(
          h.button
            .class("stax-wordmark")
            .attr("type", "button")
            .on("click", HostMsg.SetMode({ mode: "normal" }))
            .children(
              h.span.class("stax-brand-mark").attr("aria-hidden", "true").children(
                h.span,
                h.span,
                h.span,
              ),
              h.span.children("stax"),
            ),
          ...(model.mode === "creator" && model.projectName
            ? [h.span.class("stax-project-crumb").children(`/ ${model.projectName}`)]
            : []),
          h.div.class("stax-spacer"),
          ...(model.agentConnected
            ? [
                h.button
                  .class("stax-top-chip")
                  .attr("type", "button")
                  .attr("data-agent-chip", "connected")
                  .on("click", HostMsg.OpenAgentSheet())
                  .children(
                    h.span
                      .class("stax-agent-dot")
                      .attr("data-streaming", model.agentTyping ? "true" : "false"),
                    h.span.children(model.agentName),
                  ),
              ]
            : model.agentBridgeAvailable || !isOpening
              ? [
                  h.button
                    .class("stax-top-chip")
                    .attr("type", "button")
                    .attr("data-agent-chip", "idle")
                    .on("click", HostMsg.OpenAgentSheet())
                    .children(h.span.children("Connect agent")),
                ]
              : []),
          ...(model.walletActive
            ? [
                h.div.class("stax-wallet-group").children(
                  ...(model.network === "local-testnet"
                    ? [
                        h.span
                          .class("stax-top-bal")
                          .attr("aria-label", "Testnet ETH balance")
                          .children(`${formatWeiToEth(BigInt(model.ethBalanceWeiStr))} ETH`),
                      ]
                    : []),
                  h.button
                    .class("stax-top-chip")
                    .attr("type", "button")
                    .attr("data-wallet-chip", "")
                    .attr("data-network-chip", model.network)
                    .on("click", HostMsg.OpenNetworkSheet())
                    .children(
                      h.span.class("stax-net-dot").attr("data-network", model.network),
                      h.span.children(model.walletLabel),
                    ),
                ),
              ]
            : []),
          ...(!isOpening
            ? [
                h.button
                  .class("stax-theme-btn")
                  .attr("type", "button")
                  .attr("data-theme-toggle", "")
                  .attr("title", model.theme === "paper-light" ? "Switch to Obsidian Night (/theme)" : "Switch to Paper Light (/theme)")
                  .attr("aria-label", "Toggle Paper and Night theme")
                  .on("click", HostMsg.ToggleTheme())
                  .children(h.span.class("stax-theme-disc").attr("aria-hidden", "true")),
              ]
            : []),
        ),

        h.main.class("stax-main").children(
          model.integrityStatus === "blocked"
            ? h.section
                .class("stax-blocked", "stax-integrity-block")
                .attr("role", "alert")
                .children(
                  h.h1.class("stax-blocked-title").children("Stax did not open this release."),
                  h.p.class("stax-line-fact").children(
                    "The files received do not match the published release. Nothing ran.",
                  ),
                  h.details.class("stax-details").children(
                    h.summary.children("Details"),
                    h.div.class("stax-mono").children(model.integrityBlockReason),
                  ),
                  h.div.class("stax-rec-row").children(
                    h.button
                      .class("stax-primary-btn")
                      .attr("type", "button")
                      .attr("data-check-again", "")
                      .on("click", HostMsg.RequestHostReverify())
                      .children("Check again", h.span.class("stax-keyhint").children("\u21b5")),
                  ),
                )
            : isOpening
              ? h.section.class("stax-opening").children(
                  h.h1.class("stax-title").children("Ethereum apps that run on your computer."),
                  h.p.class("stax-lead").children(
                    "Try apps safely on this computer before touching real funds.",
                  ),
                  renderComposerDock(h, model, false, views),
                  ...(rec
                    ? [
                        h.div.class("stax-rec-row").children(
                          h.span.children(rec.leadText),
                          h.button
                            .class("stax-primary-btn")
                            .attr("type", "button")
                            .attr("data-start-practice", "")
                            .on("click", HostMsg.AskToSwap({}))
                            .children(rec.buttonLabel, h.span.class("stax-keyhint").children("\u21b5")),
                        ),
                      ]
                    : []),
                )
              : [
                  h.section
                    .class("stax-stream")
                    .attr("inert", streamInert ? "" : undefined)
                    .children(
                      h.ol.class("stax-timeline", "stax-chat-timeline").children(
                        ...stream.map((entry) => {
                          const frame = entry.cardFrameId ? frameById.get(entry.cardFrameId) : undefined
                          return h.li.class("stax-turn").attr("data-role", entry.role).children(
                            entry.role === "user"
                              ? h.div.class("stax-line-user").children(entry.text)
                              : entry.role === "agent"
                                ? views.renderAgentTurn(h, entry.agentName || model.agentName, entry.text, false)
                                : h.div
                                    .class("stax-assistant-line")
                                    .attr("data-tone", entry.tone === "danger" ? "danger" : "plain")
                                    .children(
                                      h.p
                                        .class("stax-line-fact", entry.tone === "danger" ? "danger" : "")
                                        .children(entry.text),
                                    ),
                            ...(entry.offerSwapChoice
                              ? [
                                  h.div.class("stax-choice-row").attr("data-swap-choice", "").children(
                                    h.button
                                      .class("stax-primary-btn")
                                      .attr("type", "button")
                                      .attr("data-build-custom-swap", "")
                                      .on("click", HostMsg.BuildCustomSwapJit())
                                      .children(
                                        "Build a custom swap",
                                        h.span.class("stax-keyhint").children("\u21b5"),
                                      ),
                                    h.button
                                      .class("stax-text-btn")
                                      .attr("type", "button")
                                      .attr("data-install-published-swap", "")
                                      .on("click", HostMsg.RequestInstallPublishedSwap())
                                      .children("Install Swap"),
                                  ),
                                ]
                              : []),
                            ...(entry.shareUrl
                              ? [
                                  h.div.class("stax-share-box").attr("data-share-box", "").children(
                                    h.div.class("stax-code-line").attr("data-share-url", "").children(entry.shareUrl),
                                    h.div.class("stax-choice-row").children(
                                      h.button
                                        .class(rec ? "stax-secondary-btn" : "stax-primary-btn")
                                        .attr("type", "button")
                                        .attr("data-copy-share-link", "")
                                        .on("click", HostMsg.RequestCopyShareLink({ shareUrl: entry.shareUrl }))
                                        .children(model.customAppShareCopied ? "Copied" : "Copy link"),
                                      ...(entry.staxUri
                                        ? [
                                            h.button
                                              .class("stax-text-btn")
                                              .attr("type", "button")
                                              .attr("data-copy-stax-uri", "")
                                              .on("click", HostMsg.RequestCopyShareLink({ shareUrl: entry.staxUri }))
                                              .children("Copy stax:// URI"),
                                          ]
                                        : []),
                                    ),
                                  ),
                                ]
                              : []),
                            ...(entry.detailsText
                              ? [
                                  h.details.class("stax-details").children(
                                    h.summary.children("Details"),
                                    h.div.class("stax-mono").children(entry.detailsText),
                                  ),
                                ]
                              : []),
                            ...(frame
                              ? [views.renderFrameShell(h, model, frame, (rec !== null || streamInert) && model.maximizedFrameId === null)]
                              : []),
                          )
                        }),
                        ...(model.agentTyping
                          ? [
                              h.li.class("stax-turn").attr("data-role", "agent").attr("data-agent-streaming", "true").children(
                                views.renderAgentTurn(h, model.agentName, model.agentStreamingText, true),
                              ),
                            ]
                          : []),
                      ),
                      ...(rec && !streamInert && model.maximizedFrameId === null
                        ? [
                            h.div.class("stax-rec-row").attr("data-recommendation", rec.kind).children(
                              h.span.class("stax-line-fact").children(rec.leadText),
                              h.button
                                .class("stax-primary-btn")
                                .attr("type", "button")
                                .attr("data-rec-action", rec.kind)
                                .on(
                                  "click",
                                  rec.kind === "risk"
                                    ? HostMsg.ShowRiskyApprovalBeat({ nowMs: Date.now() })
                                    : rec.kind === "save"
                                      ? HostMsg.OpenSaveAppSheet()
                                      : rec.kind === "share"
                                        ? HostMsg.OpenShareAppSheet()
                                        : rec.kind === "build"
                                          ? HostMsg.ExecuteSlashCommand({ command: "/build" })
                                          : HostMsg.AskToSwap({}),
                                )
                                .children(rec.buttonLabel, h.span.class("stax-keyhint").children("\u21b5")),
                            ),
                          ]
                        : []),
                    ),
                  ...(model.maximizedFrameId === null || networkOpen ? [renderComposerDock(h, model, true, views)] : []),
                ],
        ),

        ...(model.toastMessage
          ? [
              h.div.class("stax-toast").attr("role", "status").attr("inert", networkOpen ? "" : undefined).children(
                h.span.children(model.toastMessage),
                h.button
                  .class("stax-text-btn")
                  .attr("type", "button")
                  .attr("aria-label", "Dismiss")
                  .on("click", HostMsg.DismissToast())
                  .children("\u00d7"),
              ),
            ]
          : []),
      )
  },
})
