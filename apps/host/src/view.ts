import { Effect } from "effect"
import { Mount, type View } from "@effect/ui"
import { Html, HtmlServer } from "@effect/ui/html"
import { sanitizeAppSlug } from "./jit-helpers.ts"
import {
  HostEvent,
  HostModelSchema,
  HostMsg,
  computeLiveSwapQuoteDisplay,
  computeMinReceivedUsdcDisplay,
  deriveRecommendation,
  formatMcpCommand,
  getCustomSwapSourcePreview,
  getFilteredCommands,
  initialHostModel,
  isRiskyApproval,
  resolveInput,
  updateHostModel,
  type DecodedCalldataModel,
  type EmbeddedFrame,
  type FullSimulationTraceModel,
  type HostMessage,
  type HostModel,
  type McpClient,
  type TraceTab,
  type WhatsAbiReportModel,
} from "./model.ts"
import { formatMicroToUsdc, formatWeiToEth } from "./practice-math.ts"

type H = Html.H<HostMessage>

const ComposerInputRef = Html.ref("StaxComposerInput", "input")

const QUICK_ETH_PRESETS = ["0.05", "0.1", "0.25"] as const
const SLIPPAGE_OPTIONS = [
  { bps: 10, label: "0.1%" },
  { bps: 50, label: "0.5%" },
  { bps: 100, label: "1.0%" },
] as const
const AGENT_QUICK_PROMPTS = [
  "Swap 0.1 ETH for USDC",
  "Simulate a risky USDC approval",
  "What chain ID is Base?",
] as const

/** Safe pure-@effect/ui/html inline markdown formatter (fenced code, inline code, bold). Zero innerHTML. */
function renderInlineRich(h: H, line: string): Array<View.Input<HostMessage, never>> {
  const parts: Array<View.Input<HostMessage, never>> = []
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let lastIdx = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(line)) !== null) {
    if (m.index > lastIdx) {
      parts.push(line.slice(lastIdx, m.index))
    }
    const tok = m[0]!
    if (tok.startsWith("`")) {
      parts.push(h.code.class("stax-inline-code").children(tok.slice(1, -1)))
    } else if (tok.startsWith("**")) {
      parts.push(h.strong.children(tok.slice(2, -2)))
    }
    lastIdx = m.index + tok.length
  }
  if (lastIdx < line.length) {
    parts.push(line.slice(lastIdx))
  }
  return parts.length > 0 ? parts : [line]
}

function renderRichAgentText(h: H, text: string, streaming = false): Array<View.Input<HostMessage, never>> {
  const blocks = text.split(/(```[\s\S]*?```)/g)
  const nodes: Array<View.Input<HostMessage, never>> = []
  for (let i = 0; i < blocks.length; i += 1) {
    const seg = blocks[i]!
    if (!seg) continue
    if (seg.startsWith("```") && seg.endsWith("```")) {
      const inner = seg.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, "")
      nodes.push(h.pre.class("stax-agent-code").children(h.code.children(inner.trimEnd())))
    } else {
      const lines = seg.split("\n")
      const isLastBlock = i === blocks.length - 1
      lines.forEach((line, lIdx) => {
        const isLastLine = isLastBlock && lIdx === lines.length - 1
        if (line.trim() === "" && !isLastLine) {
          nodes.push(h.div.class("stax-agent-gap"))
          return
        }
        nodes.push(
          h.p.class("stax-agent-p").children(
            ...renderInlineRich(h, line),
            ...(streaming && isLastLine ? [h.span.class("stax-stream-caret").attr("aria-hidden", "true")] : []),
          ),
        )
      })
    }
  }
  if (nodes.length === 0 && streaming) {
    nodes.push(
      h.p.class("stax-agent-p", "stax-agent-thinking").children(
        h.span.class("stax-stream-bars").attr("aria-hidden", "true").children(h.span, h.span, h.span),
      ),
    )
  }
  return nodes
}

import type {
  renderSimulatorFramePro as RenderSimulatorFrameProFn,
  renderTraceInspectorPro as RenderTraceInspectorProFn,
} from "./simulator-view.ts"

export interface SimulatorViewsBundle {
  readonly renderTraceInspectorPro: typeof RenderTraceInspectorProFn
  readonly renderSimulatorFramePro: typeof RenderSimulatorFrameProFn
}

let loadedSimulatorViews: SimulatorViewsBundle | null = null

export function registerSimulatorViews(views: SimulatorViewsBundle): void {
  loadedSimulatorViews = views
}

function renderTraceInspector(
  h: H,
  trace: FullSimulationTraceModel | null,
  activeTab: TraceTab,
  onSelectTab: (tab: TraceTab) => HostMessage,
  decodedFallback?: DecodedCalldataModel | null,
  whatsAbiFallback?: WhatsAbiReportModel | null,
) {
  if (loadedSimulatorViews) {
    return loadedSimulatorViews.renderTraceInspectorPro(h, trace, activeTab, onSelectTab, {
      compact: true,
      decodedFallback: decodedFallback ?? null,
      whatsAbiFallback: whatsAbiFallback ?? null,
    })
  }
  return h.div.class("stax-trace-panel").attr("data-trace-panel", "").children(
    h.p.class("stax-line-fact").children("Loading trace inspector\u2026"),
  )
}

function renderSimulatorFrame(h: H, model: HostModel, expanded: boolean) {
  if (loadedSimulatorViews) {
    return loadedSimulatorViews.renderSimulatorFramePro(h, model, expanded)
  }
  return h.div.class("stax-frame-body", "stax-sim-workbench").attr("data-simulator-workbench", "").children(
    h.p.class("stax-line-fact").children("Loading transaction simulator\u2026"),
  )
}

function renderFrameBody(
  h: H,
  model: HostModel,
  frame: EmbeddedFrame,
  hasExternalPrimary: boolean,
  isMax = false,
) {
  if (frame.kind === "simulator") {
    return renderSimulatorFrame(h, model, isMax)
  }
  if (frame.kind === "app") {
    const quote = computeLiveSwapQuoteDisplay(model)
    const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
    const usdcAvail = formatMicroToUsdc(BigInt(model.usdcBalanceMicroStr))
    return h.form
      .class("stax-frame-body")
      .on("submit", HostMsg.RequestSwapPreview({ isTip: false }))
      .children(
        h.div.class("stax-flat-row", "stax-swap-pay-row").children(
          h.label.class("stax-row-label").attr("for", `swap-in-${frame.id}`).children("You pay"),
          h.input
            .class("stax-figure-input")
            .attr("id", `swap-in-${frame.id}`)
            .attr("data-swap-input", "")
            .attr("type", "text")
            .attr("inputmode", "decimal")
            .attr("aria-label", "ETH amount to swap")
            .value(model.swapAmountEth)
            .on("input", ({ value }) => HostMsg.UpdateSwapInput({ amountEth: value })),
          h.div.class("stax-row-unit").children(
            h.div.children("ETH"),
            h.div.class("stax-row-avail").attr("data-eth-balance", "").children(`${ethAvail} available`),
          ),
        ),
        h.div.class("stax-flat-row", "stax-swap-get-row").children(
          h.span.class("stax-row-label").children("You get"),
          h.span.class("stax-figure", "stax-figure-in").attr("data-swap-quote", "").children(quote),
          h.div.class("stax-row-unit").children(
            h.div.children("USDC"),
            h.div.class("stax-row-avail").attr("data-usdc-balance", "").children(`${usdcAvail} available`),
          ),
        ),
        h.div.class("stax-actions-end").children(
          h.button
            .class(hasExternalPrimary ? "stax-secondary-btn" : "stax-primary-btn")
            .attr("type", "submit")
            .attr("data-preview-swap", "")
            .children("Preview", h.span.class("stax-keyhint").children("\u21b5")),
        ),
      )
  }

  if (frame.kind === "custom-swap") {
    const quote = computeLiveSwapQuoteDisplay(model)
    const minOut = computeMinReceivedUsdcDisplay(model)
    const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
    const usdcAvail = formatMicroToUsdc(BigInt(model.usdcBalanceMicroStr))
    const isSaved = Boolean(frame.savedSlug)
    const isShared = frame.isShared === true

    return h.form
      .class("stax-frame-body")
      .on("submit", HostMsg.RequestSwapPreview({ isTip: false }))
      .children(
        h.div.class("stax-flat-row", "stax-swap-pay-row").children(
          h.label.class("stax-row-label").attr("for", `swap-in-${frame.id}`).children("You pay"),
          h.div.class("stax-value-stack").children(
            h.input
              .class("stax-figure-input")
              .attr("id", `swap-in-${frame.id}`)
              .attr("data-swap-input", "")
              .attr("type", "text")
              .attr("inputmode", "decimal")
              .attr("aria-label", "ETH amount to swap")
              .value(model.swapAmountEth)
              .on("input", ({ value }) => HostMsg.UpdateSwapInput({ amountEth: value })),
            h.div.class("stax-segmented").children(
              ...QUICK_ETH_PRESETS.map((amt) =>
                h.button
                  .class("stax-chip-btn")
                  .attr("type", "button")
                  .attr("data-preset-eth", amt)
                  .attr("aria-pressed", model.swapAmountEth.trim() === amt ? "true" : "false")
                  .on("click", HostMsg.UpdateSwapInput({ amountEth: amt }))
                  .children(`${amt} ETH`),
              ),
            ),
          ),
          h.div.class("stax-row-unit").children(
            h.div.children("ETH"),
            h.div.class("stax-row-avail").attr("data-eth-balance", "").children(`${ethAvail} available`),
          ),
        ),
        h.div.class("stax-flat-row", "stax-swap-get-row").children(
          h.span.class("stax-row-label").children("You get"),
          h.div.class("stax-value-stack").children(
            h.span.class("stax-figure", "stax-figure-in").attr("data-swap-quote", "").children(quote),
            h.span.class("stax-row-avail").attr("data-min-received", "").children(`Min ${minOut} USDC`),
          ),
          h.div.class("stax-row-unit").children(
            h.div.children("USDC"),
            h.div.class("stax-row-avail").attr("data-usdc-balance", "").children(`${usdcAvail} available`),
          ),
        ),
        h.div.class("stax-flat-row").children(
          h.span.class("stax-row-label").children("Max slippage"),
          h.div.class("stax-segmented").children(
            ...SLIPPAGE_OPTIONS.map((opt) =>
              h.button
                .class("stax-chip-btn")
                .attr("type", "button")
                .attr("data-slippage-bps", String(opt.bps))
                .attr("aria-pressed", model.customSlippageBps === opt.bps ? "true" : "false")
                .on("click", HostMsg.SetCustomSlippageBps({ bps: opt.bps }))
                .children(opt.label),
            ),
          ),
          h.div.class("stax-row-unit"),
        ),
        ...(frame.sourceOpen
          ? [
              h.pre
                .class("stax-source-box")
                .attr("data-custom-source", "")
                .children(getCustomSwapSourcePreview(model)),
            ]
          : []),
        h.div.class("stax-actions-end").children(
          ...(isShared && frame.shareUrl
            ? [
                h.button
                  .class("stax-text-btn")
                  .attr("type", "button")
                  .attr("data-card-copy-link", "")
                  .on("click", HostMsg.RequestCopyShareLink({ shareUrl: frame.shareUrl }))
                  .children(model.customAppShareCopied ? "Link copied" : "Copy link"),
              ]
            : isSaved
              ? [
                  h.button
                    .class("stax-text-btn")
                    .attr("type", "button")
                    .attr("data-open-share-app", "")
                    .on("click", HostMsg.OpenShareAppSheet())
                    .children("Make shareable"),
                ]
              : [
                  h.button
                    .class("stax-text-btn")
                    .attr("type", "button")
                    .attr("data-open-save-app", "")
                    .on("click", HostMsg.OpenSaveAppSheet())
                    .children("Save app"),
                  h.button
                    .class("stax-text-btn")
                    .attr("type", "button")
                    .attr("data-open-share-app", "")
                    .on("click", HostMsg.OpenShareAppSheet())
                    .children("Share"),
                ]),
          h.button
            .class(hasExternalPrimary ? "stax-secondary-btn" : "stax-primary-btn")
            .attr("type", "submit")
            .attr("data-preview-swap", "")
            .children("Preview", h.span.class("stax-keyhint").children("\u21b5")),
        ),
      )
  }

  if (frame.kind === "tip-jar") {
    const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
    const totalTips = formatWeiToEth(BigInt(model.tipTotalEthWeiStr))
    return h.form
      .class("stax-frame-body")
      .on("submit", HostMsg.RequestSwapPreview({ isTip: true }))
      .children(
        h.div.class("stax-flat-row").children(
          h.label.class("stax-row-label").attr("for", `tip-in-${frame.id}`).children("Tip amount"),
          h.input
            .class("stax-figure-input")
            .attr("id", `tip-in-${frame.id}`)
            .attr("data-tip-input", "")
            .attr("type", "text")
            .attr("inputmode", "decimal")
            .attr("aria-label", "Practice tip amount in ETH")
            .value(model.tipAmountEth)
            .on("input", ({ value }) => HostMsg.UpdateTipInput({ amountEth: value })),
          h.div.class("stax-row-unit").children(
            h.div.children("ETH"),
            h.div.class("stax-row-avail").children(`${ethAvail} available`),
          ),
        ),
        h.div.class("stax-flat-row").children(
          h.span.class("stax-row-label").children("Collected"),
          h.span.class("stax-figure").attr("data-tip-total", "").children(`${totalTips} ETH`),
          h.div.class("stax-row-unit").children(
            h.div.class("stax-row-avail").children(model.network === "local-testnet" ? "local testnet" : "Base"),
          ),
        ),
        h.div.class("stax-actions-end").children(
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-publish-btn", "")
            .on("click", HostMsg.RequestPublishReview({ nowMs: Date.now() }))
            .children("Publish"),
          h.button
            .class("stax-primary-btn")
            .attr("type", "submit")
            .attr("data-preview-tip", "")
            .children("Send tip", h.span.class("stax-keyhint").children("\u21b5")),
        ),
      )
  }

  if (frame.kind === "mcp") {
    const cmd = formatMcpCommand(model.mcpClient, model.mcpEndpoint)
    const clients: ReadonlyArray<readonly [McpClient, string]> = [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["antigravity", "Antigravity"],
      ["cli", "CLI"],
    ]
    const canLocalConnect =
      model.agentBridgeAvailable &&
      (model.mcpClient === "claude" || model.mcpClient === "codex") &&
      model.detectedClis.includes(model.mcpClient)
    const clientLabel = model.mcpClient === "codex" ? "Codex" : "Claude Code"

    return h.div.class("stax-frame-body").children(
      h.div.class("stax-client-tabs").children(
        ...clients.map(([id, label]) =>
          h.button
            .class("stax-client-tab")
            .attr("type", "button")
            .attr("aria-current", model.mcpClient === id ? "true" : undefined)
            .on("click", HostMsg.SelectMcpClient({ client: id }))
            .children(label),
        ),
      ),
      ...(canLocalConnect
        ? [
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("Live 2-way"),
              h.div.class("stax-value-stack").children(
                h.span.children(
                  model.agentConnected && model.agentBridgeMode === "local-cli"
                    ? `${model.agentName} is live. Type anything in the composer below to chat 2-way.`
                    : `Start a persistent 2-way ${clientLabel} session directly inside this Stax chat with Stax MCP attached.`,
                ),
              ),
              model.agentConnected
                ? h.button
                    .class("stax-secondary-btn")
                    .attr("type", "button")
                    .attr("data-disconnect-agent", "")
                    .on("click", HostMsg.RequestDisconnectAgent())
                    .children("Disconnect")
                : h.button
                    .class("stax-primary-btn")
                    .attr("type", "button")
                    .attr("data-connect-local-agent", model.mcpClient)
                    .on("click", HostMsg.RequestConnectAgent({ client: model.mcpClient, mode: "local-cli" }))
                    .children(`Connect ${clientLabel}`, h.span.class("stax-keyhint").children("\u21b5")),
            ),
          ]
        : []),
      h.div.class("stax-code-line").attr("data-mcp-command", "").children(cmd),
      h.p.class("stax-line-fact").attr("data-mcp-status", "").children(
        model.agentConnected
          ? `${model.agentName} connected (${model.agentBridgeMode}). Chat directly below. Only you can approve transactions or publish.`
          : model.mcpCopied
            ? "Copied. External MCP agents can chat 2-way via chat/connect, chat/read, and chat/send."
            : "Pair an external agent over 2-way MCP (chat/connect, chat/read, chat/send) or connect a local CLI above.",
      ),
      h.div.class("stax-actions-end").children(
        h.button
          .class("stax-text-btn")
          .attr("type", "button")
          .attr("data-create-tip-jar", "")
          .on("click", HostMsg.CreateLocalTipJar())
          .children("Create starter locally"),
        h.button
          .class(canLocalConnect && !model.agentConnected ? "stax-secondary-btn" : "stax-primary-btn")
          .attr("type", "button")
          .attr("data-copy-mcp", "")
          .on("click", HostMsg.RequestCopyMcp())
          .children(model.mcpCopied ? "Copied" : "Copy MCP command", h.span.class("stax-keyhint").children("\u21b5")),
      ),
    )
  }

  // Activity / Local Explorer view (shows ONLY real transactions from this session)
  return h.div.class("stax-frame-body").children(
    ...(model.activity.length === 0
      ? [h.p.class("stax-line-fact").children("No transactions yet. Try a swap on your local testnet to record one.")]
      : model.activity.map((item, idx) =>
          h.div.class("stax-flat-row").attr("data-activity-row", String(idx)).children(
            h.span.class("stax-row-label").children(item.matchedPreview ? "Matched" : "Changed"),
            h.div.children(
              h.div.children(item.summary),
              h.div.class("stax-mono", "stax-row-avail").children(`${item.txDigest.slice(0, 18)}\u2026 · Gas ${item.gasUsed}`),
              ...(item.replayed
                ? [h.div.class("stax-mono").children(`Replayed locally · envelope ${item.envelopeDigest.slice(0, 22)}\u2026`)]
                : []),
            ),
            h.button
              .class("stax-text-btn")
              .attr("type", "button")
              .attr("data-replay-activity", String(idx))
              .on("click", HostMsg.ReplayActivityTx({ index: idx }))
              .children(item.replayed ? "Replayed" : "Replay"),
          ),
        )),
  )
}

function renderFrameShell(h: H, model: HostModel, frame: EmbeddedFrame, hasExternalPrimary: boolean) {
  const isMax = model.maximizedFrameId === frame.id
  const isCollapsed = !isMax && frame.collapsed === true
  const verifiedFromChain = frame.verifiedFromChain === true
  const provenance =
    verifiedFromChain
      ? "verified"
      : frame.kind === "custom-swap"
        ? frame.savedSlug
          ? "saved"
          : "jit"
        : "local"
  const simTrace = frame.kind === "simulator" ? model.simulator.trace : null
  const proofText =
    frame.kind === "custom-swap"
      ? frame.isShared
        ? "Sealed and shareable. Anyone opening the link verifies the exact same files before running it."
        : frame.savedSlug
          ? "Saved locally on this computer. Not shared yet."
          : "Built just in time on this computer. Save or share it whenever you are ready."
      : verifiedFromChain
        ? "Checked and unchanged since published."
        : "Running on your local testnet on this computer. Not published on Base."

  return h.section
    .class("stax-frame-shell")
    .attr("data-frame-id", frame.id)
    .attr("data-kind", frame.kind)
    .attr("data-mount-key", frame.mountKey)
    .attr("data-maximized", isMax ? "true" : "false")
    .attr("data-collapsed", isCollapsed ? "true" : "false")
    .attr("data-verified-chain", verifiedFromChain ? "true" : "false")
    .attr("data-provenance", provenance)
    .children(
      h.div.class("stax-frame-inner").children(
        h.div.class("stax-frame-head").children(
          h.span.class("stax-frame-name").children(frame.title),
          ...(simTrace
            ? [
                h.span.class("stax-frame-telemetry").children(
                  `Local testnet · #${Number(simTrace.blockNumber).toLocaleString("en-US")} · Run #${simTrace.runNumber}`,
                ),
              ]
            : frame.versionLabel
              ? [
                  h.button
                    .class("stax-frame-ver")
                    .attr("type", "button")
                    .on("click", HostMsg.ToggleFrameProof({ frameId: frame.id }))
                    .children(frame.versionLabel),
                ]
              : []),
          ...(isCollapsed && frame.lastSummary
            ? [h.span.class("stax-row-avail").children(frame.lastSummary)]
            : []),
          h.div.class("stax-spacer"),
          ...(!isCollapsed && frame.kind === "custom-swap"
            ? [
                h.button
                  .class("stax-text-btn")
                  .attr("type", "button")
                  .attr("data-toggle-source", frame.id)
                  .attr("aria-pressed", frame.sourceOpen ? "true" : "false")
                  .on("click", HostMsg.ToggleCustomSource({ frameId: frame.id }))
                  .children("Source"),
              ]
            : []),
          ...(isCollapsed
            ? [
                h.button
                  .class("stax-text-btn")
                  .attr("type", "button")
                  .on("click", HostMsg.ToggleFrameCollapsed({ frameId: frame.id }))
                  .children("Open"),
              ]
            : [
                h.button
                  .class("stax-text-btn")
                  .attr("type", "button")
                  .attr("data-maximize-btn", frame.id)
                  .on(
                    "click",
                    isMax
                      ? HostMsg.MinimizeFrame({ trigger: "user" })
                      : HostMsg.MaximizeFrame({ frameId: frame.id, trigger: "user" }),
                  )
                  .children(
                    isMax ? "Minimize" : "Expand",
                    h.span.class("stax-keyhint").children(isMax ? "esc" : "\u2318E"),
                  ),
              ]),
        ),
        ...(frame.proofOpen
          ? [
              h.div.class("stax-proof-strip").children(
                h.span.children(proofText),
                ...(frame.manifestDigest
                  ? [h.span.class("stax-mono").children(`App seal: ${frame.manifestDigest}`)]
                  : model.verifiedDigest
                    ? [h.span.class("stax-mono").children(`Host seal: ${model.verifiedDigest}`)]
                    : []),
              ),
            ]
          : []),
        ...(!isCollapsed ? [renderFrameBody(h, model, frame, hasExternalPrimary, isMax)] : []),
      ),
    )
}

interface SheetFrameOptions {
  readonly tone: "clear" | "real" | "danger" | "plain"
  readonly title: string
  readonly meta?: string
  readonly classes: ReadonlyArray<string>
  readonly ariaLabel: string
  readonly composerSheetAttr?: string
  readonly asFormSubmit?: HostMessage
  readonly body: ReadonlyArray<View.Input<HostMessage, never>>
  readonly footerLeft?: ReadonlyArray<View.Input<HostMessage, never>>
  readonly footerRight: ReadonlyArray<View.Input<HostMessage, never>>
}

// The mount survives network changes and ends when the sheet leaves the dock.
const NetworkSheetFocus = Mount.make("NetworkSheetFocus", {}, (sheet: HTMLElement) =>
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

function renderSheet(h: H, o: SheetFrameOptions) {
  const scrollBody = h.div.class("stax-sheet-scroll").children(
    h.div.class("stax-sheet-head").children(
      h.span.class("stax-sheet-dot").attr("data-tone", o.tone),
      h.span.children(o.title),
      ...(o.meta ? [h.span.class("stax-spacer"), h.span.class("stax-sheet-meta").children(o.meta)] : []),
    ),
    ...o.body,
  )
  const footer = h.div.class("stax-actions-end", "stax-sheet-footer").children(
    ...(o.footerLeft && o.footerLeft.length > 0 ? [...o.footerLeft, h.span.class("stax-spacer")] : []),
    ...o.footerRight,
  )
  if (o.asFormSubmit) {
    return h.form
      .class("stax-approval-sheet", ...o.classes)
      .attr("role", "dialog")
      .attr("aria-modal", "true")
      .attr("aria-label", o.ariaLabel)
      .attr("data-tone", o.tone)
      .attr("data-composer-sheet", o.composerSheetAttr)
      .on("submit", o.asFormSubmit)
      .children(scrollBody, footer)
  }
  const section = o.composerSheetAttr === "network" ? h.section.onMount(NetworkSheetFocus()) : h.section
  return section
    .class("stax-approval-sheet", ...o.classes)
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", o.ariaLabel)
    .attr("data-tone", o.tone)
    .attr("data-composer-sheet", o.composerSheetAttr)
    .children(scrollBody, footer)
}

function renderApprovalInComposerSlot(h: H, model: HostModel) {
  const sim = model.pendingSimulation
  if (!sim) return null
  const risky = isRiskyApproval(sim)
  const sheetTone: "clear" | "real" | "danger" =
    sim.kind === "risky-approval"
      ? "danger"
      : sim.funds === "real" || sim.kind === "publish"
        ? "real"
        : "clear"
  const spenderShort =
    sim.to.length > 12 ? `${sim.to.slice(0, 6)}\u2026${sim.to.slice(-4)}` : sim.to
  const title =
    sim.kind === "risky-approval"
      ? "Risky permission"
      : sim.kind === "publish"
        ? "Permanent publish · Base"
        : sim.funds === "real"
          ? "Base · real funds"
          : "Local testnet"
  const meta = sim.trace
    ? `${sim.trace.toLabel} · ${sim.trace.gasUsed} gas`
    : `${sim.gasUsed} gas`

  const body: Array<View.Input<HostMessage, never>> = [
    ...(sim.warningText
      ? [
          h.p.class("stax-danger-verdict").attr("data-risk-warning", "").children(sim.warningText),
          h.div.class("stax-approval-delta-block").children(
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("Allowance"),
              h.span.class("stax-figure", "stax-figure-danger").children("Unlimited USDC"),
              h.span.class("stax-row-avail").children("no cap"),
            ),
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("Spender"),
              h.span.class("stax-figure", "stax-mono").children(spenderShort),
              h.span.class("stax-row-avail").children("unverified"),
            ),
          ),
        ]
      : [
          h.div.class("stax-approval-delta-block").children(
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("You pay"),
              h.div.class("stax-delta-figure-wrap").children(
                h.span.class("stax-delta-sign").attr("aria-hidden", "true").children("\u2212"),
                h.span.class("stax-figure").attr("data-preview-pay", "").children(sim.payLabel ?? `${sim.valueEth} ETH`),
              ),
              h.span.class("stax-row-avail").children(sim.funds === "real" ? "Base" : "test ETH"),
            ),
            ...(sim.receiveLabel
              ? [
                  h.div.class("stax-flat-row").children(
                    h.span.class("stax-row-label").children("You get"),
                    h.div.class("stax-delta-figure-wrap", "stax-delta-in").children(
                      h.span.class("stax-delta-sign").attr("aria-hidden", "true").children("+"),
                      h.span.class("stax-figure", "stax-figure-in").attr("data-preview-receive", "").children(sim.receiveLabel),
                    ),
                    h.span.class("stax-row-avail").children("estimated"),
                  ),
                ]
              : []),
            h.div.class("stax-flat-row", "stax-flat-row-meta").children(
              h.span.class("stax-row-label").children("Network fee"),
              h.span.class("stax-sheet-fee").children(sim.feeLabel ?? "less than $0.01"),
              h.span.class("stax-row-avail"),
            ),
          ),
        ]),
    ...(sim.trace
      ? [
          h.div.class("stax-sheet-trace-bar").children(
            h.button
              .class("stax-text-btn", "stax-sheet-trace-toggle")
              .attr("type", "button")
              .attr("data-toggle-approval-trace", "")
              .attr("aria-expanded", sim.traceOpen ? "true" : "false")
              .on("click", HostMsg.ToggleApprovalTrace())
              .children(
                h.span.class("stax-chev").attr("aria-hidden", "true"),
                sim.traceOpen
                  ? "Hide steps"
                  : `See every step (${sim.trace.tokenChanges.length} balances · ${sim.trace.storageDiffs.length} writes)`,
              ),
            h.span.class("stax-spacer"),
            h.button
              .class("stax-text-btn")
              .attr("type", "button")
              .attr("data-resimulate-quick", "")
              .on("click", HostMsg.RequestResimulateActivePreview())
              .children("Resimulate"),
            h.button
              .class("stax-text-btn")
              .attr("type", "button")
              .attr("data-open-in-simulator", "")
              .on("click", HostMsg.OpenTraceInSimulator())
              .children("Simulator \u2197"),
          ),
          ...(sim.traceOpen
            ? [
                h.div.class("stax-approval-trace-scroll").children(
                  renderTraceInspector(
                    h,
                    sim.trace,
                    sim.traceTab ?? "tokens",
                    (tab) => HostMsg.SelectApprovalTraceTab({ tab }),
                  ),
                ),
              ]
            : []),
        ]
      : [
          h.details.class("stax-details").children(
            h.summary.children("Details"),
            h.div.class("stax-mono").children(
              `Receipt ${sim.receiptId} · To ${sim.to} · Gas ${sim.gasUsed}${sim.envelopeDigest ? ` · Envelope ${sim.envelopeDigest.slice(0, 22)}\u2026` : ""}`,
            ),
          ),
        ]),
    ...(model.lastPolicyError
      ? [h.p.class("stax-danger-text").attr("role", "alert").children(model.lastPolicyError)]
      : []),
  ]

  const footerLeft: Array<View.Input<HostMessage, never>> = [
    h.span.class("stax-sheet-prov").children(sim.provenanceLine ?? "Ran on this computer."),
  ]

  const footerRight: Array<View.Input<HostMessage, never>> = risky
    ? [
        ...(sim.funds === "real" && (sim.kind === "swap" || sim.kind === "tip")
          ? [
              h.button
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-approval-use-testnet", "")
                .on("click", HostMsg.SetNetwork({ network: "local-testnet" }))
                .children("Use local testnet"),
            ]
          : []),
        h.button
          .class("stax-text-btn", "stax-danger-act")
          .attr("type", "button")
          .attr("data-approve-tx", "")
          .on(
            "click",
            sim.kind === "swap" || sim.kind === "tip"
              ? HostMsg.RequestSignActivePreview({ trigger: "user" })
              : HostMsg.ApproveWalletTx({ trigger: "user", nowMs: Date.now(), forceChord: true }),
          )
          .children(
            sim.kind === "publish" ? "Publish" : "Approve anyway",
            h.span.class("stax-keyhint").children("\u2318\u21b5"),
          ),
        h.button
          .class("stax-primary-btn")
          .attr("type", "button")
          .attr("data-cancel-tx", "")
          .on("click", HostMsg.CancelWalletTx())
          .children("Cancel", h.span.class("stax-keyhint").children("\u21b5")),
      ]
    : [
        h.button
          .class("stax-text-btn")
          .attr("type", "button")
          .attr("data-cancel-tx", "")
          .on("click", HostMsg.CancelWalletTx())
          .children("Cancel", h.span.class("stax-keyhint").children("esc")),
        h.button
          .class("stax-primary-btn")
          .attr("type", "button")
          .attr("data-approve-tx", "")
          .on("click", HostMsg.RequestSignActivePreview({ trigger: "user" }))
          .children("Approve", h.span.class("stax-keyhint").children("\u21b5")),
      ]

  return renderSheet(h, {
    tone: sheetTone,
    title,
    meta,
    classes: ["stax-wallet-drawer"],
    ariaLabel: "Transaction preview",
    body,
    footerLeft,
    footerRight,
  })
}

function renderNetworkSheet(h: H, model: HostModel) {
  const isTestnet = model.network === "local-testnet"
  const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
  const usdcAvail = formatMicroToUsdc(BigInt(model.usdcBalanceMicroStr))
  const blockDisplay = Number(model.explorerHeadBlock).toLocaleString("en-US")

  return renderSheet(h, {
    tone: isTestnet ? "clear" : "real",
    title: isTestnet ? "Local testnet" : "Base · real funds",
    meta: isTestnet ? `Block #${blockDisplay}` : "Chain 8453",
    classes: ["stax-network-sheet"],
    ariaLabel: "Network and local testnet",
    composerSheetAttr: "network",
    body: [
      h.div.class("stax-flat-row").children(
        h.span.class("stax-row-label").children("Network"),
        h.div.class("stax-segmented").children(
          h.button
            .class("stax-chip-btn")
            .attr("type", "button")
            .attr("data-select-network", "local-testnet")
            .attr("aria-pressed", isTestnet ? "true" : "false")
            .on("click", HostMsg.SetNetwork({ network: "local-testnet" }))
            .children("Local testnet"),
          h.button
            .class("stax-chip-btn")
            .attr("type", "button")
            .attr("data-select-network", "base")
            .attr("aria-pressed", !isTestnet ? "true" : "false")
            .on("click", HostMsg.SetNetwork({ network: "base" }))
            .children("Base"),
        ),
        h.div.class("stax-row-unit").children(
          h.div.class("stax-row-avail").children(isTestnet ? "sandboxed" : "real funds"),
        ),
      ),
      h.div.class("stax-flat-row").children(
        h.span.class("stax-row-label").children(isTestnet ? "Test wallet" : "Protection"),
        isTestnet
          ? h.span.class("stax-figure").attr("data-testnet-balance", "").children(`${ethAvail} ETH`)
          : h.span.class("stax-protect-line").children(
              h.span.class("stax-keyhint").children("\u2318\u21b5"),
              " required for real funds",
            ),
        h.div.class("stax-row-unit").children(
          isTestnet
            ? h.div.children(`${usdcAvail} USDC`)
            : h.div.class("stax-row-avail").children("human only"),
        ),
      ),
      h.p.class("stax-line-fact").children(
        isTestnet
          ? "Runs locally on this computer with zero real funds at risk. Mint test ETH or reset state anytime."
          : "Transactions spend real funds. Switch back to Local testnet anytime.",
      ),
    ],
    footerLeft: isTestnet
      ? [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-open-activity-from-net", "")
            .on("click", HostMsg.ExecuteSlashCommand({ command: "/activity" }))
            .children("Activity"),
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-testnet-reset", "")
            .on("click", HostMsg.RequestTestnetReset())
            .children("Reset"),
        ]
      : [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-open-activity-from-net", "")
            .on("click", HostMsg.ExecuteSlashCommand({ command: "/activity" }))
            .children("Activity"),
        ],
    footerRight: isTestnet
      ? [
          h.button
            .class("stax-secondary-btn")
            .attr("type", "button")
            .attr("data-testnet-faucet", "")
            .on("click", HostMsg.RequestTestnetFaucet())
            .children("+1 test ETH"),
          h.button
            .class("stax-primary-btn")
            .attr("type", "button")
            .attr("data-close-network-sheet", "")
            .on("click", HostMsg.DismissOverlay())
            .children("Done", h.span.class("stax-keyhint").children("\u21b5")),
        ]
      : [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-close-network-sheet", "")
            .on("click", HostMsg.DismissOverlay())
            .children("Done", h.span.class("stax-keyhint").children("esc")),
          h.button
            .class("stax-primary-btn")
            .attr("type", "button")
            .attr("data-switch-to-testnet", "")
            .on("click", HostMsg.SetNetwork({ network: "local-testnet" }))
            .children("Use local testnet", h.span.class("stax-keyhint").children("\u21b5")),
        ],
  })
}

function renderAgentSheet(h: H, model: HostModel) {
  const hasClaude = model.detectedClis.includes("claude")
  const hasCodex = model.detectedClis.includes("codex")
  const mcpCmd = formatMcpCommand(model.mcpClient, model.mcpEndpoint)

  const hasLocalConnect = model.agentBridgeAvailable && (hasClaude || hasCodex)
  return renderSheet(h, {
    tone: model.agentConnected ? "clear" : "plain",
    title: "Agent",
    meta: model.agentConnected
      ? `${model.agentName} · ${model.agentBridgeMode === "local-cli" ? "live" : "MCP"}`
      : "Not connected",
    classes: ["stax-agent-sheet"],
    ariaLabel: "Agent connection",
    composerSheetAttr: "agent",
    body: [
      ...(hasLocalConnect
        ? [
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("Local CLI"),
              h.div.class("stax-choice-row").children(
                ...(hasClaude
                  ? [
                      model.agentConnected && model.agentName === "Claude Code"
                        ? h.span
                            .class("stax-agent-live-pill")
                            .attr("data-sheet-connect-claude", "")
                            .children(h.span.class("stax-agent-dot"), "Claude Code active")
                        : h.button
                            .class(!model.agentConnected ? "stax-primary-btn" : "stax-secondary-btn")
                            .attr("type", "button")
                            .attr("data-sheet-connect-claude", "")
                            .on("click", HostMsg.RequestConnectAgent({ client: "claude", mode: "local-cli" }))
                            .children("Connect Claude Code"),
                    ]
                  : []),
                ...(hasCodex
                  ? [
                      model.agentConnected && model.agentName === "Codex"
                        ? h.span
                            .class("stax-agent-live-pill")
                            .attr("data-sheet-connect-codex", "")
                            .children(h.span.class("stax-agent-dot"), "Codex active")
                        : h.button
                            .class(!model.agentConnected && !hasClaude ? "stax-primary-btn" : "stax-secondary-btn")
                            .attr("type", "button")
                            .attr("data-sheet-connect-codex", "")
                            .on("click", HostMsg.RequestConnectAgent({ client: "codex", mode: "local-cli" }))
                            .children("Connect Codex"),
                    ]
                  : []),
              ),
            ),
          ]
        : []),
      h.div.class("stax-flat-row").children(
        h.span.class("stax-row-label").children("MCP"),
        h.div.class("stax-code-inline-row").children(
          h.div.class("stax-code-line").children(mcpCmd),
          h.button
            .class("stax-secondary-btn")
            .attr("type", "button")
            .on("click", HostMsg.RequestCopyMcp())
            .children(model.mcpCopied ? "Copied" : "Copy"),
        ),
      ),
      h.p.class("stax-line-fact").children(
        model.agentConnected
          ? `Type in the composer to chat with ${model.agentName}. Approvals remain human-only.`
          : "Pair a local CLI, or paste this command into any MCP client.",
      ),
    ],
    footerLeft: model.agentConnected
      ? [
          h.button
            .class("stax-text-btn", "stax-danger-act")
            .attr("type", "button")
            .attr("data-sheet-disconnect-agent", "")
            .on("click", HostMsg.RequestDisconnectAgent())
            .children("Disconnect"),
        ]
      : [],
    footerRight: [
      h.button
        .class("stax-text-btn")
        .attr("type", "button")
        .on("click", HostMsg.DismissOverlay())
        .children("Done", h.span.class("stax-keyhint").children("esc")),
    ],
  })
}

function renderSaveOrShareSheet(h: H, model: HostModel) {
  if (model.composerSheet === "none") return null
  if (model.composerSheet === "network") return renderNetworkSheet(h, model)
  if (model.composerSheet === "agent") return renderAgentSheet(h, model)
  const isShare = model.composerSheet === "share-app"
  const cleanSlug = sanitizeAppSlug(model.customAppNameDraft)

  return renderSheet(h, {
    tone: isShare ? "real" : "clear",
    title: isShare ? "Make shareable" : "Save custom app",
    meta: "version 0.1.0",
    classes: ["stax-save-sheet"],
    ariaLabel: isShare ? "Make custom app shareable" : "Save custom app",
    composerSheetAttr: model.composerSheet,
    asFormSubmit: HostMsg.SubmitSaveCustomApp({ makeShareable: isShare }),
    body: [
      h.div.class("stax-flat-row").children(
        h.label.class("stax-row-label").attr("for", "stax-custom-app-name").children("App name"),
        h.div.class("stax-value-stack").children(
          h.input
            .class("stax-figure-input", "stax-sheet-name-input")
            .attr("id", "stax-custom-app-name")
            .attr("data-save-app-name", "")
            .attr("type", "text")
            .attr("placeholder", "my-swap")
            .attr("aria-label", "App name")
            .value(model.customAppNameDraft)
            .on("input", ({ value }) => HostMsg.UpdateCustomAppNameDraft({ value })),
          h.span.class("stax-row-avail", "stax-mono").children(`/open ${cleanSlug}`),
        ),
      ),
      h.p.class("stax-line-fact").children(
        isShare
          ? `Seals the exact files for "${cleanSlug}" so anyone opening the link verifies them before anything runs.`
          : "Saved on this computer only.",
      ),
    ],
    footerLeft: isShare
      ? []
      : [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-save-and-share-btn", "")
            .on("click", HostMsg.SubmitSaveCustomApp({ makeShareable: true }))
            .children("Save and share"),
        ],
    footerRight: isShare
      ? [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-cancel-sheet", "")
            .on("click", HostMsg.DismissOverlay())
            .children("Cancel", h.span.class("stax-keyhint").children("esc")),
          h.button
            .class("stax-primary-btn")
            .attr("type", "submit")
            .attr("data-confirm-share-app", "")
            .children("Make shareable", h.span.class("stax-keyhint").children("\u21b5")),
        ]
      : [
          h.button
            .class("stax-text-btn")
            .attr("type", "button")
            .attr("data-cancel-sheet", "")
            .on("click", HostMsg.DismissOverlay())
            .children("Cancel", h.span.class("stax-keyhint").children("esc")),
          h.button
            .class("stax-primary-btn")
            .attr("type", "submit")
            .attr("data-confirm-save-app", "")
            .children("Save app", h.span.class("stax-keyhint").children("\u21b5")),
        ],
  })
}

function renderComposerDock(h: H, model: HostModel, dockedBottom: boolean) {
  const filtered = getFilteredCommands(model.commandQuery, model.savedApps)
  const approval = model.walletDrawerOpen ? renderApprovalInComposerSlot(h, model) : null
  const saveSheet = !approval && model.composerSheet !== "none" ? renderSaveOrShareSheet(h, model) : null
  const activeSheet = approval ?? saveSheet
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

export const StaxHostComponent = Html.component({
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
    SimulatorViewLoaded: ($, payload) => $.set(updateHostModel($.model, payload)),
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
                  renderComposerDock(h, model, false),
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
                                ? h.div.class("stax-agent-turn").children(
                                    h.div.class("stax-agent-badge").children(
                                      h.span.class("stax-agent-dot").attr("data-streaming", "false"),
                                      h.span.children(entry.agentName || model.agentName || "Agent"),
                                    ),
                                    h.div.class("stax-agent-body").children(
                                      ...renderRichAgentText(h, entry.text, false),
                                    ),
                                  )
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
                              ? [renderFrameShell(h, model, frame, (rec !== null || streamInert) && model.maximizedFrameId === null)]
                              : []),
                          )
                        }),
                        ...(model.agentTyping
                          ? [
                              h.li.class("stax-turn").attr("data-role", "agent").attr("data-agent-streaming", "true").children(
                                h.div.class("stax-agent-turn").children(
                                  h.div.class("stax-agent-badge").children(
                                    h.span.class("stax-agent-dot").attr("data-streaming", "true"),
                                    h.span.children(model.agentName || "Agent"),
                                  ),
                                  h.div.class("stax-agent-body").children(
                                    ...renderRichAgentText(h, model.agentStreamingText, true),
                                  ),
                                ),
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
                  ...(model.maximizedFrameId === null || networkOpen ? [renderComposerDock(h, model, true)] : []),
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

/** Server-side / test HTML renderer powered by `@effect/ui/html` `HtmlServer.renderToHtml`. */
export function renderHostModelToHtml(model: HostModel = initialHostModel()): Promise<string> {
  return Effect.runPromise(HtmlServer.renderToHtml(StaxHostComponent, model)).then((res) => res.html)
}
