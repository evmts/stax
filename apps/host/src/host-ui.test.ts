import { describe, expect, it } from "bun:test"
import { HtmlServer } from "@effect/ui/html"
import { Effect } from "effect"
import { makeBrowserViews } from "./browser-view.ts"
import { sanitizeAppSlug } from "./jit-helpers.ts"
import { checkAgentResponse, copyText, isNativeEnterTarget, singlePendingAction } from "./main.ts"
import { HostMsg, initialHostModel, updateHostModel } from "./model.ts"
import { formatPreviewEth, formatWeiToEth, parseEthToWei, simulationAmounts } from "./practice-math.ts"
import { makeHostComponent } from "./shell.ts"
import { renderHostModelToHtml } from "./view.ts"

describe("host controls", () => {
  it("renders full server views while a cold browser shell waits for its own controls", async () => {
    const model = updateHostModel(initialHostModel(), HostMsg.ExecuteSlashCommand({ command: "/connect" }))
    const views = makeBrowserViews()
    const browser = makeHostComponent(views)
    const render = async () => (await Effect.runPromise(HtmlServer.renderToHtml(browser, model))).html
    const cold = await render()
    expect(cold).toContain("Loading Connect your agent")
    expect(cold).not.toContain("data-mcp-command")

    const server = await renderHostModelToHtml(model)
    expect(server).toContain("data-mcp-command")
    expect(await render()).toBe(cold)
    const prefetch = views.prefetch()
    expect(views.prefetch()).toBe(prefetch)
    await prefetch
    expect(await render()).toBe(server)
  })

  it("keeps the network sheet available above a maximized frame and makes the background inert", async () => {
    const model = { ...initialHostModel(), mode: "creator" as const, toastMessage: "Saved", maximizedFrameId: "frame" }
    const open = updateHostModel(model, HostMsg.OpenNetworkSheet())
    const html = await renderHostModelToHtml(open)
    expect(html).toContain('data-composer-sheet="network"')
    for (const region of ["stax-topbar", "stax-stream", "stax-toast"]) {
      expect(html).toMatch(new RegExp(`<[^>]*class="${region}"[^>]*\\binert\\b`))
    }
    const closed = await renderHostModelToHtml(updateHostModel(open, HostMsg.DismissOverlay()))
    expect(closed).not.toContain("inert")
    expect(closed).not.toContain('data-composer-sheet="network"')
  })

  it("leaves Enter to a focused button or its child inside a sheet", () => {
    const button = { tagName: "BUTTON" }
    const target = { closest: (selector: string) => selector.includes("button") ? button : null } as Element
    const sheet = { contains: (node: unknown) => node === button } as Element
    expect(isNativeEnterTarget(target, sheet)).toBe(true)
    expect(isNativeEnterTarget(target)).toBe(true)
    expect(isNativeEnterTarget(target, { contains: () => false } as unknown as Element)).toBe(false)
    expect(isNativeEnterTarget(null)).toBe(false)
  })

  it("ignores duplicate UI actions and unlocks on either outcome", async () => {
    const first = Promise.withResolvers<number>()
    let runs = 0
    const request = singlePendingAction(async (value: number) => {
      runs += 1
      if (runs === 1) return first.promise
      if (runs === 2) throw new Error("failed")
      return value
    })
    const pending = request(1)
    expect(await request(2)).toBeUndefined()
    expect(runs).toBe(1)
    first.resolve(1)
    expect(await pending).toBe(1)
    await expect(request(3)).rejects.toThrow("failed")
    expect(await request(4)).toBe(4)
  })

  it("accepts successful agent responses and rejects HTTP errors", async () => {
    await expect(checkAgentResponse({ ok: true, status: 204 })).resolves.toBeUndefined()
    await expect(checkAgentResponse({ ok: false, status: 500 })).rejects.toThrow("HTTP 500")
  })

  it("marks copies only after the clipboard accepts the text", async () => {
    const model = initialHostModel()
    const request = HostMsg.RequestCopyShareLink({ shareUrl: "fixture" })
    const copied = updateHostModel(model, HostMsg.MarkShareCopied())
    expect(copied.customAppShareCopied).toBe(true)
    expect(updateHostModel(copied, request).customAppShareCopied).toBe(false)
    expect(updateHostModel(updateHostModel(model, HostMsg.MarkMcpCopied()), HostMsg.RequestCopyMcp()).mcpCopied).toBe(false)
    const sim = updateHostModel(model, HostMsg.MarkSimCopied({ tag: "value" }))
    expect(updateHostModel(sim, HostMsg.RequestCopySimText({ value: "1", tag: "value" })).simulator.copiedTag).toBe("")
    expect(await copyText("abc", undefined)).toBe(false)
    const denied = { clipboard: { writeText: async () => { throw new Error("denied") } } }
    expect(await copyText("abc", denied)).toBe(false)
    let written = ""
    const browser = { clipboard: { writeText: async (text: string) => { written = text } } }
    expect(await copyText("abc", browser)).toBe(true)
    expect(written).toBe("abc")
  })

  it("keeps app slugs stable when truncation lands on a hyphen", () => {
    const name = "a".repeat(39)
    expect(sanitizeAppSlug(name + " b")).toBe(name)
    expect(sanitizeAppSlug(sanitizeAppSlug(name + "--b"))).toBe(name)
  })
})

describe("practice amounts", () => {
  it("renders the exact amount and clears the practice preview on Cancel", async () => {
    const valueEth = formatPreviewEth(parseEthToWei("0.00001")!)
    const preview = updateHostModel(initialHostModel(), HostMsg.OpenWalletDrawer({
      simulation: {
        receiptId: "preview-1",
        to: "fixture",
        gasUsed: "21000",
        succeeded: true,
        funds: "practice",
        kind: "swap",
        valueEth,
        payLabel: `${valueEth} ETH`,
      },
    }))
    const html = await renderHostModelToHtml(preview)
    expect(html).toContain("data-cancel-tx")
    expect(html).toContain("0.00001 ETH")
    const cancelled = updateHostModel(preview, HostMsg.CancelWalletTx())
    expect(cancelled.walletDrawerOpen).toBe(false)
    expect(cancelled.pendingSimulation).toBeNull()
  })

  it("round trips the full preview amount without changing compact balance labels", () => {
    for (const raw of ["0.00001", "0.12345", "0.000000000000000001", "120.123456789123456789"]) {
      const wei = parseEthToWei(raw)!
      expect(formatPreviewEth(wei)).toBe(raw)
      expect(parseEthToWei(formatPreviewEth(wei))).toBe(wei)
    }
    expect(formatWeiToEth(123450000000000000n)).toBe("0.1234")
  })

  it("distinguishes an omitted simulation balance from a zero override", () => {
    expect(parseEthToWei("0")).toBeNull()
    expect(simulationAmounts(undefined, " ", 23n)).toEqual({ valueWei: 23n, fromBalanceWei: undefined })
    expect(simulationAmounts("0.0", "0", 23n)).toEqual({ valueWei: 0n, fromBalanceWei: 0n })
    expect(simulationAmounts("", "0.000000000000000001")).toEqual({ valueWei: 0n, fromBalanceWei: 1n })
    for (const invalid of [".5", "abc", "-1", "0.1234567890123456789"]) {
      expect(simulationAmounts(invalid, "", 23n)).toHaveProperty("error")
      expect(simulationAmounts("1", invalid)).toHaveProperty("error")
    }
  })
})
