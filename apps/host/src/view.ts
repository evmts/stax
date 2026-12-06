import { Effect } from "effect"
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

function renderTraceInspector(
  h: H,
  trace: FullSimulationTraceModel | null,
  activeTab: TraceTab,
  onSelectTab: (tab: TraceTab) => HostMessage,
  decodedFallback?: DecodedCalldataModel | null,
  whatsAbiFallback?: WhatsAbiReportModel | null,
) {
  const decoded = trace?.decodedCall ?? decodedFallback ?? null
  const whatsAbi = trace?.whatsAbi ?? whatsAbiFallback ?? null
  const tabs: ReadonlyArray<readonly [TraceTab, string]> = [
    ["tokens", `Tokens (${trace?.tokenChanges.length ?? 0})`],
    ["storage", `Storage (${trace?.storageDiffs.length ?? 0})`],
    ["calldata", "Calldata & ABI"],
    ["logs", `Logs (${trace?.logs.length ?? 0})`],
    ["whatsabi", `WhatsABI (${whatsAbi?.selectorCount ?? 0})`],
  ]

  return h.div.class("stax-trace-panel").attr("data-trace-panel", "").children(
    ...(trace
      ? [
          h.div.class("stax-trace-summary").children(
            h.span
              .class("stax-trace-pill", trace.succeeded ? "ok" : "danger")
              .attr("data-trace-status", trace.succeeded ? "ok" : "revert")
              .children(trace.succeeded ? `Run #${trace.runNumber} · Success` : `Run #${trace.runNumber} · Reverted`),
            h.span.class("stax-mono").children(`Gas ${trace.gasUsed} / ${trace.gasLimit}`),
            h.span.class("stax-mono").children(`Block #${trace.blockNumber}`),
            h.span
              .class("stax-trace-pill", trace.toVerified ? "ok" : "warn")
              .children(`${trace.toLabel} · ${trace.toProtocol}`),
          ),
          ...(trace.warnings.length > 0
            ? trace.warnings.map((w) => h.p.class("stax-danger-text").children(w))
            : []),
        ]
      : []),
    h.div.class("stax-segmented", "stax-trace-tabs").children(
      ...tabs.map(([id, label]) =>
        h.button
          .class("stax-chip-btn")
          .attr("type", "button")
          .attr("data-trace-tab", id)
          .attr("aria-pressed", activeTab === id ? "true" : "false")
          .on("click", onSelectTab(id))
          .children(label),
      ),
    ),
    h.div.class("stax-trace-body").children(
      ...(activeTab === "tokens"
        ? trace && trace.tokenChanges.length > 0
          ? trace.tokenChanges.map((tc) =>
              h.div.class("stax-trace-row").attr("data-token-change", tc.symbol).children(
                h.div.class("stax-trace-row-top").children(
                  h.span
                    .class("stax-trace-delta", tc.direction === "in" ? "in" : "out")
                    .children(tc.deltaFormatted),
                  h.span.class("stax-trace-name").children(`${tc.name} (${tc.symbol})`),
                  h.span
                    .class("stax-trace-pill", tc.verified ? "ok" : "danger")
                    .attr("data-token-verified", tc.verified ? "true" : "false")
                    .children(
                      tc.verified
                        ? `Verified · ${tc.tokenLists.slice(0, 2).join(", ")}`
                        : "Unverified token",
                    ),
                ),
                h.div.class("stax-mono", "stax-row-avail").children(
                  `${tc.accountLabel} (${tc.account.slice(0, 10)}...) · ${tc.standard.toUpperCase()} · ${tc.decimals} decimals · ${tc.tokenAddress.slice(0, 14)}...`,
                ),
              ),
            )
          : [h.p.class("stax-line-fact").children("No token balance deltas in this simulation run.")]
        : activeTab === "storage"
          ? trace && trace.storageDiffs.length > 0
            ? trace.storageDiffs.map((sd, idx) =>
                h.div.class("stax-trace-row").attr("data-storage-diff", String(idx)).children(
                  h.div.class("stax-trace-row-top").children(
                    h.span.class("stax-trace-name").children(sd.contractName),
                    h.span.class("stax-mono", "stax-row-avail").children(sd.slotLabel),
                  ),
                  h.div.class("stax-mono", "stax-trace-slot-line").children(`slot ${sd.slot}`),
                  h.div.class("stax-trace-diff-vals").children(
                    h.span.class("stax-diff-before").children(sd.decodedBefore),
                    h.span.class("stax-row-avail").children("\u2192"),
                    h.span.class("stax-diff-after").children(sd.decodedAfter),
                  ),
                  h.div.class("stax-mono", "stax-row-avail").children(
                    `${sd.before.slice(0, 18)}... \u2192 ${sd.after.slice(0, 18)}...`,
                  ),
                ),
              )
            : [h.p.class("stax-line-fact").children("No contract storage slots modified.")]
          : activeTab === "calldata"
            ? decoded
              ? [
                  h.div.class("stax-trace-row").children(
                    h.div.class("stax-trace-row-top").children(
                      h.span.class("stax-mono").children(decoded.selector),
                      h.span.class("stax-trace-name").children(decoded.functionName),
                      h.span.class("stax-trace-pill", "ok").children(decoded.abiSource),
                    ),
                    h.div.class("stax-mono", "stax-row-avail").children(decoded.signature),
                  ),
                  ...decoded.params.map((p) =>
                    h.div.class("stax-trace-param").children(
                      h.span.class("stax-mono").children(`${p.name} (${p.type})`),
                      h.span.class("stax-mono").children(p.display ? `${p.display} · ${p.value}` : p.value),
                    ),
                  ),
                  h.div.class("stax-code-line").children(decoded.rawCalldata),
                ]
              : [h.p.class("stax-line-fact").children("Click Decode Calldata or Simulate to inspect ABI parameters.")]
            : activeTab === "logs"
              ? trace && trace.logs.length > 0
                ? trace.logs.map((log, idx) =>
                    h.div.class("stax-trace-row").attr("data-trace-log", String(idx)).children(
                      h.div.class("stax-trace-row-top").children(
                        h.span.class("stax-trace-name").children(`${log.contractName} · ${log.eventName}`),
                        h.span.class("stax-mono", "stax-row-avail").children(`topic0 ${log.topic0.slice(0, 14)}...`),
                      ),
                      h.div.class("stax-mono", "stax-row-avail").children(log.signature),
                      ...log.args.map((a) =>
                        h.div.class("stax-trace-param").children(
                          h.span.class("stax-mono").children(a.name),
                          h.span.class("stax-mono").children(a.display ? `${a.display} (${a.value})` : a.value),
                        ),
                      ),
                    ),
                  )
                : [h.p.class("stax-line-fact").children("No EVM logs emitted in this simulation.")]
              : whatsAbi
                ? [
                    h.div.class("stax-trace-row").children(
                      h.div.class("stax-trace-row-top").children(
                        h.span.class("stax-trace-name").children("Voltaire WhatsABI Bytecode Extraction"),
                        h.span.class("stax-trace-pill", "ok").children(`${whatsAbi.bytecodeBytes} bytes`),
                      ),
                      h.div.class("stax-mono", "stax-row-avail").children(
                        `Selectors: ${whatsAbi.selectorCount} · Events: ${whatsAbi.eventCount} · SSTORE: ${whatsAbi.hasSstore ? "yes" : "no"} · SLOAD: ${whatsAbi.hasSload ? "yes" : "no"}`,
                      ),
                    ),
                    ...whatsAbi.selectors.map((sel) =>
                      h.div.class("stax-trace-param").attr("data-whatsabi-selector", sel.selector).children(
                        h.span.class("stax-mono").children(`${sel.selector} [${sel.stateMutability}]`),
                        h.span.class("stax-mono").children(sel.signature ?? "unknown selector"),
                      ),
                    ),
                    ...whatsAbi.events.map((ev) =>
                      h.div.class("stax-trace-param").children(
                        h.span.class("stax-mono").children(`event ${ev.topic0.slice(0, 14)}...`),
                        h.span.class("stax-mono").children(ev.signature ?? "unknown topic0"),
                      ),
                    ),
                  ]
                : [h.p.class("stax-line-fact").children("No contract bytecode inspected yet. Click WhatsABI Extract.")]),
    ),
  )
}

function renderSimulatorFrame(h: H, model: HostModel) {
  const sim = model.simulator
  const presets: ReadonlyArray<readonly [string, string]> = [
    ["swap", "Uniswap V3 Swap"],
    ["risky-approve", "USDC Approve (Risky)"],
    ["usdc-transfer", "USDC Transfer"],
    ["weth-deposit", "WETH Deposit"],
    ["unverified-token", "Unverified Token + WhatsABI"],
  ]

  return h.div.class("stax-frame-body", "stax-sim-workbench").attr("data-simulator-workbench", "").children(
    h.div.class("stax-segmented").children(
      ...presets.map(([id, label]) =>
        h.button
          .class("stax-chip-btn")
          .attr("type", "button")
          .attr("data-sim-preset", id)
          .on("click", HostMsg.SelectSimulatorPreset({ preset: id }))
          .children(label),
      ),
    ),
    h.div.class("stax-sim-grid").children(
      h.label.class("stax-sim-field").children(
        h.span.class("stax-row-label").children("Target contract (to)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-to", "")
          .value(sim.to)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "to", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-row-label").children("Value (ETH)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-value", "")
          .value(sim.valueEth)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "valueEth", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-row-label").children("Gas limit"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("data-sim-gas", "")
          .value(sim.gasLimit)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "gasLimit", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-row-label").children("Override balance (ETH)"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("placeholder", "current fork balance")
          .value(sim.fromBalanceEth)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "fromBalanceEth", value })),
      ),
      h.label.class("stax-sim-field").children(
        h.span.class("stax-row-label").children("Override block #"),
        h.input
          .class("stax-name-input", "stax-mono")
          .attr("type", "text")
          .attr("placeholder", model.explorerHeadBlock)
          .value(sim.blockNumber)
          .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "blockNumber", value })),
      ),
    ),
    h.label.class("stax-sim-field").children(
      h.span.class("stax-row-label").children("Solidity signature (for ABI auto-encode / decode)"),
      h.input
        .class("stax-name-input", "stax-mono")
        .attr("type", "text")
        .attr("data-sim-signature", "")
        .value(sim.signature)
        .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "signature", value })),
    ),
    h.label.class("stax-sim-field").children(
      h.span.class("stax-row-label").children("ABI params (JSON array)"),
      h.input
        .class("stax-name-input", "stax-mono")
        .attr("type", "text")
        .attr("data-sim-args", "")
        .value(sim.argsJson)
        .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "argsJson", value })),
    ),
    h.label.class("stax-sim-field").children(
      h.span.class("stax-row-label").children("Calldata (0x...)"),
      h.input
        .class("stax-name-input", "stax-mono")
        .attr("type", "text")
        .attr("data-sim-calldata", "")
        .value(sim.calldata)
        .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "calldata", value })),
    ),
    h.label.class("stax-sim-field").children(
      h.span.class("stax-row-label").children("Bytecode override (optional, for WhatsABI extraction)"),
      h.input
        .class("stax-name-input", "stax-mono")
        .attr("type", "text")
        .attr("placeholder", "Leave blank to extract WhatsABI from target contract bytecode on local fork")
        .attr("data-sim-bytecode", "")
        .value(sim.bytecodeInput)
        .on("input", ({ value }) => HostMsg.UpdateSimulatorField({ field: "bytecodeInput", value })),
    ),
    ...(sim.errorText ? [h.p.class("stax-danger-text").children(sim.errorText)] : []),
    h.div.class("stax-actions-end").children(
      h.button
        .class("stax-text-btn")
        .attr("type", "button")
        .attr("data-sim-encode-btn", "")
        .on("click", HostMsg.RequestEncodeAbi())
        .children("Encode ABI"),
      h.button
        .class("stax-text-btn")
        .attr("type", "button")
        .attr("data-sim-decode-btn", "")
        .on("click", HostMsg.RequestDecodeAbi())
        .children("Decode Calldata"),
      h.button
        .class("stax-secondary-btn")
        .attr("type", "button")
        .attr("data-sim-whatsabi-btn", "")
        .on("click", HostMsg.RequestWhatsAbiExtract())
        .children("WhatsABI"),
      h.button
        .class("stax-primary-btn")
        .attr("type", "button")
        .attr("data-sim-run-btn", "")
        .on("click", HostMsg.RequestRunSimulator())
        .children(sim.trace ? "Resimulate" : "Simulate", h.span.class("stax-keyhint").children("\u21b5")),
    ),
    ...(sim.trace || sim.decodedPreview || sim.whatsAbiPreview
      ? [
          renderTraceInspector(
            h,
            sim.trace,
            sim.activeTab,
            (tab) => HostMsg.SelectSimulatorTab({ tab }),
            sim.decodedPreview,
            sim.whatsAbiPreview,
          ),
        ]
      : []),
  )
}

function renderFrameBody(h: H, model: HostModel, frame: EmbeddedFrame, hasExternalPrimary: boolean) {
  if (frame.kind === "simulator") {
    return renderSimulatorFrame(h, model)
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
          h.span.class("stax-swap-bridge").attr("aria-hidden", "true").children("\u2193"),
        ),
        h.div.class("stax-flat-row", "stax-swap-get-row").children(
          h.span.class("stax-row-label").children("You get"),
          h.span.class("stax-figure").attr("data-swap-quote", "").children(quote),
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
          h.span.class("stax-swap-bridge").attr("aria-hidden", "true").children("\u2193"),
        ),
        h.div.class("stax-flat-row", "stax-swap-get-row").children(
          h.span.class("stax-row-label").children("You get"),
          h.div.class("stax-value-stack").children(
            h.span.class("stax-figure").attr("data-swap-quote", "").children(quote),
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
          h.div.class("stax-row-unit").children(h.div.class("stax-row-avail").children("guard")),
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
              h.div.class("stax-mono", "stax-row-avail").children(`${item.txDigest.slice(0, 18)}... · Gas ${item.gasUsed}`),
              ...(item.replayed
                ? [h.div.class("stax-mono").children(`Replayed locally · envelope ${item.envelopeDigest.slice(0, 22)}...`)]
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
    .children(
      h.div.class("stax-frame-inner").children(
        h.div.class("stax-frame-head").children(
          h.span.class("stax-frame-name").children(frame.title),
          ...(frame.versionLabel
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
                  .on("click", HostMsg.ToggleCustomSource({ frameId: frame.id }))
                  .children(frame.sourceOpen ? "Hide source" : "Source"),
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
        ...(!isCollapsed ? [renderFrameBody(h, model, frame, hasExternalPrimary)] : []),
      ),
    )
}

function renderApprovalInComposerSlot(h: H, model: HostModel) {
  const sim = model.pendingSimulation
  if (!sim) return null
  const risky = isRiskyApproval(sim)

  return h.section
    .class("stax-approval-sheet", "stax-wallet-drawer")
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", "Transaction preview")
    .children(
      h.div.class("stax-sheet-head").children(
        ...(sim.kind !== "risky-approval" && sim.kind !== "publish" && sim.funds !== "real"
          ? [h.span.class("stax-agent-dot")]
          : []),
        h.span.children(
          sim.kind === "risky-approval"
            ? "Preview · risky permission"
            : sim.kind === "publish"
              ? "Preview · permanent publish"
              : sim.funds === "real"
                ? "Preview · Base (real funds)"
                : "Preview · local testnet",
        ),
      ),
      ...(sim.warningText
        ? [h.p.class("stax-danger-text").attr("data-risk-warning", "").children(sim.warningText)]
        : [
            h.div.children(
              h.div.class("stax-flat-row").children(
                h.span.class("stax-row-label").children("You pay"),
                h.span.class("stax-figure").attr("data-preview-pay", "").children(sim.payLabel ?? `${sim.valueEth} ETH`),
                h.span,
              ),
              ...(sim.receiveLabel
                ? [
                    h.div.class("stax-flat-row").children(
                      h.span.class("stax-row-label").children("You get"),
                      h.span.class("stax-figure").attr("data-preview-receive", "").children(sim.receiveLabel),
                      h.span,
                    ),
                  ]
                : []),
              h.div.class("stax-flat-row").children(
                h.span.class("stax-row-label").children("Network fee"),
                h.span.class("stax-row-label").children(sim.feeLabel ?? "less than $0.01"),
                h.span,
              ),
            ),
          ]),
      h.p.class("stax-line-fact").children(sim.provenanceLine ?? "Ran on this computer."),
      ...(sim.trace
        ? [
            h.div.class("stax-choice-row").children(
              h.button
                .class("stax-secondary-btn")
                .attr("type", "button")
                .attr("data-toggle-approval-trace", "")
                .on("click", HostMsg.ToggleApprovalTrace())
                .children(
                  sim.traceOpen
                    ? "Hide full trace"
                    : `Inspect trace (${sim.trace.tokenChanges.length} tokens · ${sim.trace.storageDiffs.length} slots · Run #${sim.trace.runNumber})`,
                ),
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
                .children("Open ABI workbench"),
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
                    h.div.class("stax-resim-bar").attr("data-resim-bar", "").children(
                      h.div.class("stax-sim-grid").children(
                        h.label.class("stax-sim-field").children(
                          h.span.class("stax-row-avail").children("Value (ETH)"),
                          h.input
                            .class("stax-name-input", "stax-mono")
                            .attr("type", "text")
                            .attr("data-resim-value", "")
                            .value(sim.resimValueDraft ?? sim.valueEth)
                            .on("input", ({ value }) => HostMsg.UpdateResimDraft({ field: "value", value })),
                        ),
                        h.label.class("stax-sim-field").children(
                          h.span.class("stax-row-avail").children("Gas limit"),
                          h.input
                            .class("stax-name-input", "stax-mono")
                            .attr("type", "text")
                            .attr("data-resim-gas", "")
                            .value(sim.resimGasDraft ?? "185000")
                            .on("input", ({ value }) => HostMsg.UpdateResimDraft({ field: "gas", value })),
                        ),
                        h.label.class("stax-sim-field").children(
                          h.span.class("stax-row-avail").children("Balance override"),
                          h.input
                            .class("stax-name-input", "stax-mono")
                            .attr("type", "text")
                            .attr("placeholder", "ETH")
                            .value(sim.resimBalanceDraft ?? "")
                            .on("input", ({ value }) => HostMsg.UpdateResimDraft({ field: "balance", value })),
                        ),
                      ),
                      h.div.class("stax-actions-end").children(
                        h.button
                          .class("stax-secondary-btn")
                          .attr("type", "button")
                          .attr("data-resimulate-overrides", "")
                          .on("click", HostMsg.RequestResimulateActivePreview())
                          .children("Resimulate with overrides"),
                      ),
                    ),
                  ),
                ]
              : []),
          ]
        : [
            h.details.class("stax-details").children(
              h.summary.children("Details"),
              h.div.class("stax-mono").children(
                `Receipt ${sim.receiptId} · To ${sim.to} · Gas ${sim.gasUsed}${sim.envelopeDigest ? ` · Envelope ${sim.envelopeDigest.slice(0, 22)}...` : ""}`,
              ),
            ),
          ]),
      ...(model.lastPolicyError
        ? [h.p.class("stax-danger-text").attr("role", "alert").children(model.lastPolicyError)]
        : []),
      h.div.class("stax-actions-end").children(
        risky
          ? [
              ...(sim.funds === "real" && (sim.kind === "swap" || sim.kind === "tip")
                ? [
                    h.button
                      .class("stax-text-btn")
                      .attr("type", "button")
                      .attr("data-approval-use-testnet", "")
                      .on("click", HostMsg.SetNetwork({ network: "local-testnet" }))
                      .children("Switch to local testnet"),
                  ]
                : []),
              h.button
                .class("stax-text-btn")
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
            ],
      ),
    )
}

function renderNetworkSheet(h: H, model: HostModel) {
  const isTestnet = model.network === "local-testnet"
  const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
  const usdcAvail = formatMicroToUsdc(BigInt(model.usdcBalanceMicroStr))
  const blockDisplay = Number(model.explorerHeadBlock).toLocaleString("en-US")

  return h.section
    .class("stax-approval-sheet", "stax-network-sheet")
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", "Network and local testnet")
    .attr("data-composer-sheet", "network")
    .children(
      h.div.class("stax-sheet-head").children(
        ...(isTestnet ? [h.span.class("stax-agent-dot")] : []),
        h.span.children(isTestnet ? "Network · local testnet" : "Network · Base"),
      ),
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
        h.span.class("stax-figure").attr("data-testnet-balance", "").children(
          isTestnet ? `${ethAvail} ETH` : "Cmd+Enter",
        ),
        h.div.class("stax-row-unit").children(
          h.div.children(isTestnet ? `${usdcAvail} USDC` : "required"),
          h.div.class("stax-row-avail").attr("data-testnet-block", "").children(
            isTestnet ? `Block #${blockDisplay}` : "real funds",
          ),
        ),
      ),
      h.p.class("stax-line-fact").children(
        isTestnet
          ? "Runs locally on this computer with zero real funds at risk. Mint test ETH or reset state anytime."
          : "Transactions use real funds and require Cmd+Enter confirmation. Switch back to Local testnet anytime to try apps safely.",
      ),
      h.div.class("stax-actions-end").children(
        isTestnet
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
                .attr("data-open-activity-from-net", "")
                .on("click", HostMsg.ExecuteSlashCommand({ command: "/activity" }))
                .children("Activity"),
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
      ),
    )
}

function renderAgentSheet(h: H, model: HostModel) {
  const hasClaude = model.detectedClis.includes("claude")
  const hasCodex = model.detectedClis.includes("codex")
  const mcpCmd = formatMcpCommand(model.mcpClient, model.mcpEndpoint)

  return h.section
    .class("stax-approval-sheet", "stax-agent-sheet")
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", "2-way agent connection")
    .attr("data-composer-sheet", "agent")
    .children(
      h.div.class("stax-sheet-head").children(
        ...(model.agentConnected ? [h.span.class("stax-agent-dot")] : []),
        h.span.children(
          model.agentConnected
            ? `Agent · ${model.agentName} (${model.agentBridgeMode === "local-cli" ? "2-way live" : "2-way MCP"})`
            : "Connect a 2-way coding agent",
        ),
      ),
      ...(model.agentBridgeAvailable
        ? [
            h.div.class("stax-flat-row").children(
              h.span.class("stax-row-label").children("Local CLI"),
              h.div.class("stax-choice-row").children(
                ...(hasClaude
                  ? [
                      h.button
                        .class(
                          model.agentConnected && model.agentName === "Claude Code"
                            ? "stax-secondary-btn"
                            : "stax-primary-btn",
                        )
                        .attr("type", "button")
                        .attr("data-sheet-connect-claude", "")
                        .on("click", HostMsg.RequestConnectAgent({ client: "claude", mode: "local-cli" }))
                        .children(
                          model.agentConnected && model.agentName === "Claude Code"
                            ? "Claude Code active"
                            : "Connect Claude Code",
                        ),
                    ]
                  : []),
                ...(hasCodex
                  ? [
                      h.button
                        .class("stax-secondary-btn")
                        .attr("type", "button")
                        .attr("data-sheet-connect-codex", "")
                        .on("click", HostMsg.RequestConnectAgent({ client: "codex", mode: "local-cli" }))
                        .children(
                          model.agentConnected && model.agentName === "Codex"
                            ? "Codex active"
                            : "Connect Codex",
                        ),
                    ]
                  : []),
              ),
              h.div.class("stax-row-unit").children(
                h.div.class("stax-row-avail").children("streaming"),
              ),
            ),
          ]
        : []),
      h.div.class("stax-code-line").children(mcpCmd),
      h.p.class("stax-line-fact").children(
        model.agentConnected
          ? `Type anything in the composer to chat 2-way with ${model.agentName}. Wallet approvals remain human-only.`
          : "Connect a local CLI above for instant 2-way chat, or attach an external MCP agent using chat/connect, chat/read, and chat/send.",
      ),
      h.div.class("stax-actions-end").children(
        ...(model.agentConnected
          ? [
              h.button
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-sheet-disconnect-agent", "")
                .on("click", HostMsg.RequestDisconnectAgent())
                .children("Disconnect"),
            ]
          : []),
        h.button
          .class("stax-text-btn")
          .attr("type", "button")
          .on("click", HostMsg.RequestCopyMcp())
          .children(model.mcpCopied ? "Copied" : "Copy MCP"),
        h.button
          .class("stax-secondary-btn")
          .attr("type", "button")
          .on("click", HostMsg.DismissOverlay())
          .children("Done", h.span.class("stax-keyhint").children("esc")),
      ),
    )
}

function renderSaveOrShareSheet(h: H, model: HostModel) {
  if (model.composerSheet === "none") return null
  if (model.composerSheet === "network") return renderNetworkSheet(h, model)
  if (model.composerSheet === "agent") return renderAgentSheet(h, model)
  const isShare = model.composerSheet === "share-app"
  const cleanSlug = sanitizeAppSlug(model.customAppNameDraft)

  return h.form
    .class("stax-approval-sheet", "stax-save-sheet")
    .attr("role", "dialog")
    .attr("aria-modal", "true")
    .attr("aria-label", isShare ? "Make custom app shareable" : "Save custom app")
    .attr("data-composer-sheet", model.composerSheet)
    .on("submit", HostMsg.SubmitSaveCustomApp({ makeShareable: isShare }))
    .children(
      h.div.class("stax-sheet-head").children(isShare ? "Make custom app shareable" : "Save custom app"),
      h.div.class("stax-flat-row").children(
        h.label.class("stax-row-label").attr("for", "stax-custom-app-name").children("App name"),
        h.input
          .class("stax-name-input")
          .attr("id", "stax-custom-app-name")
          .attr("data-save-app-name", "")
          .attr("type", "text")
          .attr("placeholder", "my-swap")
          .attr("aria-label", "App name")
          .value(model.customAppNameDraft)
          .on("input", ({ value }) => HostMsg.UpdateCustomAppNameDraft({ value })),
        h.div.class("stax-row-unit").children(h.div.class("stax-row-avail").children("0.1.0")),
      ),
      h.p.class("stax-line-fact").children(
        isShare
          ? `Seals the exact files for "${cleanSlug}" so anyone opening the link verifies them before anything runs.`
          : `Saved on this computer as "${cleanSlug}". Reopen anytime with /open ${cleanSlug}.`,
      ),
      h.div.class("stax-actions-end").children(
        isShare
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
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-save-and-share-btn", "")
                .on("click", HostMsg.SubmitSaveCustomApp({ makeShareable: true }))
                .children("Save and share"),
              h.button
                .class("stax-primary-btn")
                .attr("type", "submit")
                .attr("data-confirm-save-app", "")
                .children("Save app", h.span.class("stax-keyhint").children("\u21b5")),
            ],
      ),
    )
}

function renderComposerDock(h: H, model: HostModel, dockedBottom: boolean) {
  const filtered = getFilteredCommands(model.commandQuery, model.savedApps)
  const approval = model.walletDrawerOpen ? renderApprovalInComposerSlot(h, model) : null
  const saveSheet = !approval && model.composerSheet !== "none" ? renderSaveOrShareSheet(h, model) : null
  const activeSheet = approval ?? saveSheet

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
              h.form.class("stax-composer-box").on("submit", HostMsg.SubmitComposer()).children(
                h.input
                  .ref(ComposerInputRef)
                  .class("stax-composer-input")
                  .attr("type", "text")
                  .attr("name", "composer")
                  .attr("aria-label", "Ask to swap, open an app, or type /")
                  .attr(
                    "placeholder",
                    model.agentConnected
                      ? `Message ${model.agentName}, ask to swap, or type /`
                      : model.mode === "creator"
                        ? "Paste an address, or type / for commands"
                        : "Ask to swap, open an app, or type /",
                  )
                  .value(model.composerDraft)
                  .on("input", ({ value }) => HostMsg.UpdateComposerDraft({ value })),
                h.span.class("stax-composer-hints").attr("aria-hidden", "true").children(
                  h.span.class("stax-keyhint").children("/"),
                  h.span.class("stax-keyhint").children("\u21b5"),
                ),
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
    RequestCopyMcp: ($) => {
      const command = formatMcpCommand($.model.mcpClient, $.model.mcpEndpoint)
      return $.set(updateHostModel($.model, { _tag: "MarkMcpCopied" })).emit(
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
    const streamInert = model.walletDrawerOpen || model.composerSheet !== "none"

    return h.div
      .class("stax-shell")
      .attr("data-mode", model.mode)
      .attr("data-theme", model.theme)
      .attr("data-integrity", model.integrityStatus)
      .children(
        // Borderless 44px top bar: ONLY `stax` at Second 0; max 4 items total
        h.header.class("stax-topbar").children(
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
                    h.span.class("stax-agent-dot"),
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
                h.button
                  .class("stax-top-chip")
                  .attr("type", "button")
                  .attr("data-wallet-chip", "")
                  .attr("data-network-chip", model.network)
                  .on("click", HostMsg.OpenNetworkSheet())
                  .children(
                    ...(model.network === "local-testnet" ? [h.span.class("stax-agent-dot")] : []),
                    h.span.children(model.walletLabel),
                  ),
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
                    "Try anything safely on a built-in local testnet before touching real funds.",
                  ),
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
                  renderComposerDock(h, model, false),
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
                                      h.span.class("stax-agent-dot"),
                                      h.span.children(entry.agentName || model.agentName || "Agent"),
                                    ),
                                    h.div.class("stax-agent-body").children(entry.text),
                                  )
                                : h.div.class("stax-assistant-line").children(
                                    h.span.class("stax-turn-mark").attr("aria-hidden", "true"),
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
                                    h.span.class("stax-agent-dot"),
                                    h.span.children(model.agentName || "Agent"),
                                    h.button
                                      .class("stax-text-btn", "stax-stop-btn")
                                      .attr("type", "button")
                                      .attr("data-stop-agent", "")
                                      .on("click", HostMsg.RequestStopAgent())
                                      .children("Stop"),
                                  ),
                                  h.div.class("stax-agent-body").children(
                                    model.agentStreamingText || "Thinking...",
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
                  ...(model.maximizedFrameId === null ? [renderComposerDock(h, model, true)] : []),
                ],
        ),

        // Optional explicit MCP connection sheet (when triggered via ToggleMcpSheet)
        ...(model.mcpSheetOpen
          ? [
              h.div.class("stax-composer-dock").attr("data-docked", "bottom").children(
                h.div.class("stax-composer-inner").children(
                  h.aside.class("stax-approval-sheet", "stax-mcp-sheet").attr("role", "dialog").children(
                    h.div.class("stax-sheet-head").children("Connect your agent"),
                    h.div.class("stax-code-line").children(formatMcpCommand(model.mcpClient, model.mcpEndpoint)),
                    h.div.class("stax-actions-end").children(
                      h.button
                        .class("stax-primary-btn")
                        .attr("type", "button")
                        .on("click", HostMsg.ToggleMcpSheet({ open: false }))
                        .children("Done"),
                    ),
                  ),
                ),
              ),
            ]
          : []),

        ...(model.toastMessage
          ? [
              h.div.class("stax-toast").attr("role", "status").children(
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
