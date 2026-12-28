import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect } from "effect"
import { HostMsg, type HostMessage } from "./model.ts"
import { NetworkSheetFocus, type InteractiveViews } from "./shell.ts"

/** Each shell shares a single import across idle prefetch, deep links, frames and sheets. */
export function makeBrowserViews(): InteractiveViews & { prefetch(): Promise<void> } {
  let views: InteractiveViews | undefined
  let pending: Promise<void> | undefined
  let failed = false

  const prefetch = () => {
    if (pending) return pending
    failed = false
    pending = import("./interactive-view.ts").then(
      (module) => { views = module },
      () => {
        failed = true
        pending = undefined
      },
    )
    return pending
  }

  // Mount delivers the result only while the placeholder is still on screen.
  // A late import never reopens a dismissed sheet or replays an earlier action.
  const LoadViews = Mount.make("LoadInteractiveViews", {}, () =>
    Effect.promise(prefetch).pipe(Effect.as(HostMsg.InteractiveViewsChanged())),
  )
  const placeholder = (h: Html.H<HostMessage>, label: string) =>
    failed
      ? h.p.class("stax-line-fact").attr("role", "alert").children("Couldn’t load this view. Reload the page to try again.")
      : h.p.class("stax-line-fact").attr("role", "status").onMount(LoadViews()).children(`Loading ${label}…`)

  return {
    prefetch,
    renderAgentTurn: (h, name, text, streaming) => views
      ? views.renderAgentTurn(h, name, text, streaming)
      : placeholder(h, "message"),
    renderFrameShell: (h, model, frame, hasExternalPrimary) => views
      ? views.renderFrameShell(h, model, frame, hasExternalPrimary)
      : placeholder(h, frame.title),
    renderComposerSheet(h, model) {
      if (views) return views.renderComposerSheet(h, model)
      // Keep Tab and Escape inside Network while loading. Replacing the div
      // with the real section moves focus to its first enabled control.
      const network = model.composerSheet === "network"
      const dialog = network ? h.div.class("stax-network-sheet").onMount(NetworkSheetFocus()) : h.div
      return dialog
        .class("stax-approval-sheet")
        .attr("role", "dialog")
        .attr("aria-modal", "true")
        .attr("aria-label", network ? "Network and local testnet" : "Controls")
        .children(
          placeholder(h, "controls"),
          h.button.class("stax-text-btn").attr("type", "button").on("click", HostMsg.DismissOverlay()).children("Cancel"),
        )
    },
  }
}
