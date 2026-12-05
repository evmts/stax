import { Effect } from "effect"
import { Html, HtmlServer } from "@effect/ui/html"
import {
  HostModelSchema,
  HostMsg,
  SLASH_COMMANDS,
  initialHostModel,
  updateHostModel,
  type HostModel,
} from "./model.ts"

export const StaxHostComponent = Html.component({
  name: "StaxHost",
  props: HostModelSchema,
  model: HostModelSchema,
  message: HostMsg,
}).make({
  init: ($) => $.set($.props),
  update: {
    SetMode: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleTheme: ($, payload) => $.set(updateHostModel($.model, payload)),
    NavigateStaxUri: ($, payload) => $.set(updateHostModel($.model, payload)),
    IntegrityVerified: ($, payload) => $.set(updateHostModel($.model, payload)),
    IntegrityBlocked: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenWalletDrawer: ($, payload) => $.set(updateHostModel($.model, payload)),
    ApproveWalletTx: ($, payload) => $.set(updateHostModel($.model, payload)),
    OpenFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    MaximizeFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    MinimizeFrame: ($, payload) => $.set(updateHostModel($.model, payload)),
    AppendChat: ($, payload) => $.set(updateHostModel($.model, payload)),
    SetCommandPalette: ($, payload) => $.set(updateHostModel($.model, payload)),
    ToggleMcpSheet: ($, payload) => $.set(updateHostModel($.model, payload)),
    UpdateGreenfield: ($, payload) => $.set(updateHostModel($.model, payload)),
    ShowToastIfSlow: ($, payload) => $.set(updateHostModel($.model, payload)),
  },
  view: (h, model) => {
    const sriLabel =
      model.integrityStatus === "verified"
        ? `SRI Verified (${model.verifiedDigest.slice(0, 18)}...)`
        : model.integrityStatus === "blocked"
          ? "SRI BLOCKED"
          : "Unverified"

    return h.main
      .class("stax-shell")
      .attr("data-mode", model.mode)
      .attr("data-theme", model.theme)
      .children(
        h.header.class("stax-topbar").children(
          h.strong.children("Stax"),
          h.form.class("stax-address-bar").attr("role", "search").children(
            h.input
              .class("stax-mono")
              .attr("name", "stax-uri")
              .attr("value", model.addressBar)
              .attr("aria-label", "stax URI address bar"),
            h.span
              .class("stax-sri-badge")
              .attr("data-integrity", model.integrityStatus)
              .children(sriLabel),
          ),
          h.nav.attr("aria-label", "Host mode").children(
            h.button.attr("type", "button").attr("data-mode-btn", "normal").children("Normal Mode"),
            h.button.attr("type", "button").attr("data-mode-btn", "creator").children("Creator Mode"),
            h.button.attr("type", "button").attr("data-theme-toggle", "").children(model.theme),
          ),
        ),

        // Hard-fail Integrity Block Screen takes over immediately when blocked
        ...(model.integrityStatus === "blocked"
          ? [
              h.section
                .class("stax-integrity-block")
                .attr("role", "alert")
                .children(
                  h.h2.children("Integrity Verification Failed"),
                  h.p.children("Stax halted execution. Zero soft-fail bypasses are permitted."),
                  h.p.class("stax-mono").children(model.integrityBlockReason),
                ),
            ]
          : model.mode === "normal"
            ? [
                h.section.class("stax-normal-mode").attr("aria-label", "Trustless Wallet Browser").children(
                  h.article.class("stax-explorer-pane").children(
                    h.h2.children("Local-First Base Explorer"),
                    h.p.class("stax-mono").children(`Head block #${model.explorerHeadBlock}`),
                  ),
                  ...(model.walletDrawerOpen && model.pendingSimulation
                    ? [
                        h.aside.class("stax-wallet-drawer").attr("aria-label", "Wallet simulation approval").children(
                          h.h3.children("ZEVM Simulation Receipt"),
                          h.p.class("stax-mono").children(`Receipt: ${model.pendingSimulation.receiptId}`),
                          h.p.class("stax-mono").children(`To: ${model.pendingSimulation.to} (${model.pendingSimulation.valueEth} ETH)`),
                          h.p.children(model.pendingSimulation.succeeded ? "Simulation Succeeded" : "Simulation Reverted"),
                        ),
                      ]
                    : []),
                ),
              ]
            : [
                h.section.class("stax-creator-mode").attr("aria-label", "Creator Mode Chat Workspace").children(
                  h.ol.class("stax-chat-timeline").children(
                    ...model.chat.map((entry) =>
                      h.li.attr("data-role", entry.role).children(h.p.children(entry.text)),
                    ),
                  ),
                  h.section.class("stax-greenfield-card").children(
                    h.h3.children(`Greenfield: ${model.greenfield.appName}`),
                    h.p.children(
                      `Phase: ${model.greenfield.phase} (${model.greenfield.completedSteps}/${model.greenfield.totalSteps})`,
                    ),
                  ),
                  ...(model.commandPaletteOpen
                    ? [
                        h.aside.class("stax-command-palette").attr("role", "dialog").children(
                          h.h3.children("Commands"),
                          h.ul.children(
                            ...SLASH_COMMANDS.filter((c) => c.command.includes(model.commandQuery)).map((c) =>
                              h.li.children(h.code.children(c.command), h.span.children(` — ${c.description}`)),
                            ),
                          ),
                        ),
                      ]
                    : []),
                  ...(model.mcpSheetOpen
                    ? [
                        h.aside.class("stax-mcp-sheet").attr("role", "dialog").children(
                          h.h3.children("Code-Mode MCP Connection"),
                          h.p.class("stax-mono").children(model.mcpEndpoint),
                        ),
                      ]
                    : []),
                ),
              ]),

        // Embedded frames live in one stable container keyed by mountKey -> zero remount on maximize/minimize
        h.section.class("stax-frame-host").children(
          ...model.frames.map((frame) =>
            h.div
              .class("stax-frame-slot")
              .attr("data-frame-id", frame.id)
              .attr("data-mount-key", frame.mountKey)
              .attr("data-maximized", model.maximizedFrameId === frame.id ? "true" : "false")
              .children(h.span.children(frame.title)),
          ),
        ),

        ...(model.toastMessage ? [h.div.class("stax-toast").attr("role", "status").children(model.toastMessage)] : []),
        ...(model.lastPolicyError
          ? [h.div.class("stax-policy-alert").attr("role", "alert").children(model.lastPolicyError)]
          : []),
      )
  },
})

/** Server-side / test HTML renderer powered by `@effect/ui/html` `HtmlServer.renderToHtml`. */
export function renderHostModelToHtml(model: HostModel = initialHostModel()): Promise<string> {
  return Effect.runPromise(HtmlServer.renderToHtml(StaxHostComponent, model)).then((res) => res.html)
}
