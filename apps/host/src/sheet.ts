import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HostMsg, type HostMessage, type HostModel } from "./model.ts"
import { formatMicroToUsdc, formatWeiToEth } from "./practice-math.ts"
import { NetworkSheetFocus } from "./shell.ts"

type H = Html.H<HostMessage>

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

export function renderSheet(h: H, o: SheetFrameOptions) {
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

export function renderNetworkSheet(h: H, model: HostModel) {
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
