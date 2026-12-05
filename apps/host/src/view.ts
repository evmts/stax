import { Effect } from "effect"
import { Html, HtmlServer } from "@effect/ui/html"
import {
  HostEvent,
  HostModelSchema,
  HostMsg,
  computeLiveSwapQuoteDisplay,
  deriveRecommendation,
  formatMcpCommand,
  getFilteredCommands,
  initialHostModel,
  isRiskyApproval,
  updateHostModel,
  type EmbeddedFrame,
  type HostMessage,
  type HostModel,
  type McpClient,
} from "./model.ts"
import { formatMicroToUsdc, formatWeiToEth } from "./practice.ts"

type H = Html.H<HostMessage>

const ComposerInputRef = Html.ref("StaxComposerInput", "input")

function renderFrameBody(h: H, model: HostModel, frame: EmbeddedFrame) {
  if (frame.kind === "app") {
    const quote = computeLiveSwapQuoteDisplay(model)
    const ethAvail = formatWeiToEth(BigInt(model.ethBalanceWeiStr))
    const usdcAvail = formatMicroToUsdc(BigInt(model.usdcBalanceMicroStr))
    return h.form
      .class("stax-frame-body")
      .on("submit", HostMsg.RequestSwapPreview({ isTip: false }))
      .children(
        h.div.class("stax-flat-row").children(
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
        h.div.class("stax-flat-row").children(
          h.span.class("stax-row-label").children("You get"),
          h.span.class("stax-figure").attr("data-swap-quote", "").children(quote),
          h.div.class("stax-row-unit").children(
            h.div.children("USDC"),
            h.div.class("stax-row-avail").attr("data-usdc-balance", "").children(`${usdcAvail} available`),
          ),
        ),
        h.div.class("stax-actions-end").children(
          h.button
            .class("stax-primary-btn")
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
          h.div.class("stax-row-unit").children(h.div.class("stax-row-avail").children("local practice")),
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
      h.div.class("stax-code-line").attr("data-mcp-command", "").children(cmd),
      h.p.class("stax-line-fact").attr("data-mcp-status", "").children(
        model.agentConnected
          ? `${model.agentName} connected. It can read, build, and preview. Only you can approve transactions or publish.`
          : model.mcpCopied
            ? "Copied. Waiting for your agent."
            : "Waiting for your agent.",
      ),
      h.div.class("stax-actions-end").children(
        h.button
          .class("stax-text-btn")
          .attr("type", "button")
          .attr("data-create-tip-jar", "")
          .on("click", HostMsg.CreateLocalTipJar())
          .children("Create starter locally"),
        h.button
          .class("stax-primary-btn")
          .attr("type", "button")
          .attr("data-copy-mcp", "")
          .on("click", HostMsg.RequestCopyMcp())
          .children(model.mcpCopied ? "Copied" : "Copy", h.span.class("stax-keyhint").children("\u21b5")),
      ),
    )
  }

  // Activity / Local Explorer view (shows ONLY real transactions from this session — never a fake feed)
  return h.div.class("stax-frame-body").children(
    ...(model.activity.length === 0
      ? [h.p.class("stax-line-fact").children("No transactions yet. Try a practice swap to record one locally.")]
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

function renderFrameShell(h: H, model: HostModel, frame: EmbeddedFrame) {
  const isMax = model.maximizedFrameId === frame.id
  const isCollapsed = !isMax && frame.collapsed === true
  const verifiedFromChain = frame.verifiedFromChain === true

  return h.section
    .class("stax-frame-shell")
    .attr("data-frame-id", frame.id)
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
                h.span.children(
                  verifiedFromChain
                    ? "Checked against Base. Unchanged since published."
                    : "Local practice app running on this computer. Not published on Base.",
                ),
                ...(model.verifiedDigest
                  ? [h.span.class("stax-mono").children(`Host seal: ${model.verifiedDigest}`)]
                  : []),
              ),
            ]
          : []),
        ...(!isCollapsed ? [renderFrameBody(h, model, frame)] : []),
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
        sim.kind === "risky-approval"
          ? "Preview · risky permission"
          : sim.kind === "publish"
            ? "Preview · permanent publish"
            : `Preview · ${sim.funds ?? "practice"}`,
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
      h.details.class("stax-details").children(
        h.summary.children("Details"),
        h.div.class("stax-mono").children(
          `Receipt ${sim.receiptId} · To ${sim.to} · Gas ${sim.gasUsed}${sim.envelopeDigest ? ` · Envelope ${sim.envelopeDigest.slice(0, 22)}...` : ""}`,
        ),
      ),
      ...(model.lastPolicyError
        ? [h.p.class("stax-danger-text").attr("role", "alert").children(model.lastPolicyError)]
        : []),
      h.div.class("stax-actions-end").children(
        risky
          ? [
              h.button
                .class("stax-text-btn")
                .attr("type", "button")
                .attr("data-approve-tx", "")
                .on(
                  "click",
                  HostMsg.ApproveWalletTx({ trigger: "user", nowMs: Date.now(), forceChord: true }),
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

function renderComposerDock(h: H, model: HostModel, dockedBottom: boolean) {
  const filtered = getFilteredCommands(model.commandQuery)
  const approval = model.walletDrawerOpen ? renderApprovalInComposerSlot(h, model) : null

  return h.div
    .class("stax-composer-dock")
    .attr("data-docked", dockedBottom ? "bottom" : "inline")
    .children(
      h.div.class("stax-composer-inner").children(
        ...(approval
          ? [approval]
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
                  .attr("aria-label", "Open an app, address, or transaction")
                  .attr(
                    "placeholder",
                    model.mode === "creator"
                      ? "Paste an address, or type / for commands"
                      : "Open an app, address, or transaction",
                  )
                  .value(model.composerDraft)
                  .on("input", ({ value }) => HostMsg.UpdateComposerDraft({ value })),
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
    StartPractice: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateSwapInput: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateTipInput: ($, payload) => $.set(updateHostModel($.model, payload)),
    RequestSwapPreview: ($, payload) => {
      const isTip = payload.isTip === true
      const amountEth = isTip ? $.model.tipAmountEth : $.model.swapAmountEth
      return $.set(updateHostModel($.model, payload)).emit(
        HostEvent.RequestedSwapPreview({ amountEth, isTip }),
      )
    },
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
      return $.set(updateHostModel($.model, { _tag: "MarkMcpCopied" })).emit(
        HostEvent.RequestedCopyMcp({ command }),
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
    SubmitComposer: ($, payload) => $.set(updateHostModel($.model, payload)),
    ExecuteSlashCommand: ($, payload) => $.set(updateHostModel($.model, payload)),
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
            .children("stax"),
          ...(model.mode === "creator" && model.projectName
            ? [h.span.class("stax-project-crumb").children(`/ ${model.projectName}`)]
            : []),
          h.div.class("stax-spacer"),
          ...(model.agentConnected
            ? [
                h.span.class("stax-top-chip").children(
                  h.span.class("stax-agent-dot"),
                  h.span.children(model.agentName),
                ),
              ]
            : []),
          ...(model.walletActive
            ? [
                h.button
                  .class("stax-top-chip")
                  .attr("type", "button")
                  .attr("data-wallet-chip", "")
                  .on("click", HostMsg.ExecuteSlashCommand({ command: "/activity" }))
                  .children(model.walletLabel),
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
                    "You see what a transaction will do before you agree to it.",
                  ),
                  ...(rec
                    ? [
                        h.div.class("stax-rec-row").children(
                          h.span.children(rec.leadText),
                          h.button
                            .class("stax-primary-btn")
                            .attr("type", "button")
                            .attr("data-start-practice", "")
                            .on("click", HostMsg.StartPractice())
                            .children(rec.buttonLabel, h.span.class("stax-keyhint").children("\u21b5")),
                        ),
                      ]
                    : []),
                  renderComposerDock(h, model, false),
                )
              : [
                  h.section
                    .class("stax-stream")
                    .attr("inert", model.walletDrawerOpen ? "" : undefined)
                    .children(
                      h.ol.class("stax-timeline", "stax-chat-timeline").children(
                        ...stream.map((entry) => {
                          const frame = entry.cardFrameId ? frameById.get(entry.cardFrameId) : undefined
                          return h.li.class("stax-turn").attr("data-role", entry.role).children(
                            entry.role === "user"
                              ? h.div.class("stax-line-user").children(entry.text)
                              : h.p
                                  .class("stax-line-fact", entry.tone === "danger" ? "danger" : "")
                                  .children(entry.text),
                            ...(entry.detailsText
                              ? [
                                  h.details.class("stax-details").children(
                                    h.summary.children("Details"),
                                    h.div.class("stax-mono").children(entry.detailsText),
                                  ),
                                ]
                              : []),
                            ...(frame ? [renderFrameShell(h, model, frame)] : []),
                          )
                        }),
                      ),
                      ...(rec && !model.walletDrawerOpen && model.maximizedFrameId === null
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
                                    : rec.kind === "build"
                                      ? HostMsg.ExecuteSlashCommand({ command: "/build" })
                                      : rec.kind === "copy"
                                        ? HostMsg.RequestCopyMcp()
                                        : rec.kind === "publish"
                                          ? HostMsg.RequestPublishReview({ nowMs: Date.now() })
                                          : HostMsg.ExecuteSlashCommand({ command: rec.command }),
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
