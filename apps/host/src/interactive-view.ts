import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { sanitizeAppSlug } from "./jit-helpers.ts"
import {
  HostMsg,
  computeLiveSwapQuoteDisplay,
  computeMinReceivedUsdcDisplay,
  formatMcpCommand,
  getCustomSwapSourcePreview,
  isRiskyApproval,
  type EmbeddedFrame,
  type HostMessage,
  type HostModel,
  type McpClient,
} from "./model.ts"
import { formatMicroToUsdc, formatWeiToEth } from "./practice-math.ts"
import { renderNetworkSheet, renderSheet } from "./sheet.ts"
import { renderSimulatorFramePro, renderTraceInspectorPro } from "./simulator-view.ts"

type H = Html.H<HostMessage>

const QUICK_ETH_PRESETS = ["0.05", "0.1", "0.25"] as const
const SLIPPAGE_OPTIONS = [
  { bps: 10, label: "0.1%" },
  { bps: 50, label: "0.5%" },
  { bps: 100, label: "1.0%" },
] as const

export interface SimulatorViewsBundle {
  readonly renderTraceInspectorPro: typeof renderTraceInspectorPro
  readonly renderSimulatorFramePro: typeof renderSimulatorFramePro
}

let simulatorViews: SimulatorViewsBundle = { renderSimulatorFramePro, renderTraceInspectorPro }

export function registerSimulatorViews(views: SimulatorViewsBundle): void {
  simulatorViews = views
}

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

export function renderAgentTurn(h: H, name: string, text: string, streaming: boolean) {
  return h.div.class("stax-agent-turn").children(
    h.div.class("stax-agent-badge").children(
      h.span.class("stax-agent-dot").attr("data-streaming", String(streaming)),
      h.span.children(name || "Agent"),
    ),
    h.div.class("stax-agent-body").children(...renderRichAgentText(h, text, streaming)),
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
    return simulatorViews.renderSimulatorFramePro(h, model, isMax)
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

export function renderFrameShell(h: H, model: HostModel, frame: EmbeddedFrame, hasExternalPrimary: boolean) {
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
                  simulatorViews.renderTraceInspectorPro(
                    h,
                    sim.trace,
                    sim.traceTab ?? "tokens",
                    (tab) => HostMsg.SelectApprovalTraceTab({ tab }),
                    { compact: true, decodedFallback: null, whatsAbiFallback: null },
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

export function renderComposerSheet(h: H, model: HostModel) {
  if (model.walletDrawerOpen && model.pendingSimulation) return renderApprovalInComposerSlot(h, model)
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
