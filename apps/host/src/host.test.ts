import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import {
  HostPlatform,
  PaperThemeTokens,
  TOAST_THRESHOLD_MS,
  initialHostModel,
  makeHostLayers,
  makeWebHostLayers,
  renderHostModelToHtml,
  updateHostModel,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"

describe("@stax/host pure-DI chat-first host shell", () => {
  it("enforces Paper theme tokens and 300ms toast threshold", () => {
    expect(PaperThemeTokens.light.bg).toBe("#f7f4ee")
    expect(PaperThemeTokens.dark.bg).toBe("#0d1514")
    expect(PaperThemeTokens.light.accent).toBe("#0f766e")
    expect(PaperThemeTokens.dark.accent).toBe("#45c4b2")
    expect(TOAST_THRESHOLD_MS).toBe(300)

    let m = initialHostModel()
    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 120, message: "Fast op" })
    expect(m.toastMessage).toBe("")
    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 300, message: "Syncing fork..." })
    expect(m.toastMessage).toBe("Syncing fork...")
  })

  it("switches Normal Mode <-> Creator Mode, enforces personOnly, and keeps frames zero-remount", async () => {
    let m = initialHostModel("https://stack.tevm.sh")
    const originalFramesRef = m.frames

    // Agent cannot maximize or minimize frames
    const deniedMax = updateHostModel(m, {
      _tag: "MaximizeFrame",
      frameId: "explorer-main",
      trigger: "agent",
    })
    expect(deniedMax.maximizedFrameId).toBeNull()
    expect(deniedMax.lastPolicyError).toContain("PersonOnlyViolationError")

    // User maximizes frame with ZERO remount (frames array & mountKey preserved identically)
    const maxd = updateHostModel(m, {
      _tag: "MaximizeFrame",
      frameId: "explorer-main",
      trigger: "user",
    })
    expect(maxd.maximizedFrameId).toBe("explorer-main")
    expect(maxd.frames).toBe(originalFramesRef)
    expect(maxd.frames[0]!.mountKey).toBe("mount:explorer-main")

    // User minimizes back to chat without losing frames
    const mind = updateHostModel(maxd, { _tag: "MinimizeFrame", trigger: "user" })
    expect(mind.maximizedFrameId).toBeNull()
    expect(mind.frames).toBe(originalFramesRef)

    // Creator Mode renders chat timeline, command palette, MCP sheet, and greenfield card
    let creator = updateHostModel(mind, { _tag: "SetMode", mode: "creator" })
    creator = updateHostModel(creator, { _tag: "SetCommandPalette", open: true, query: "/mcp" })
    creator = updateHostModel(creator, { _tag: "ToggleMcpSheet", open: true })
    const html = await renderHostModelToHtml(creator)
    expect(html).toContain('data-mode="creator"')
    expect(html).toContain("Code-Mode MCP Connection")
    expect(html).toContain('data-mount-key="mount:explorer-main"')
  })

  it("renders hard-fail integrity block screen and rejects agent wallet approvals", async () => {
    let m = initialHostModel()
    m = updateHostModel(m, {
      _tag: "OpenWalletDrawer",
      simulation: {
        receiptId: "zevm-sim-1",
        to: "0x2222222222222222222222222222222222222222",
        valueEth: "0.25",
        gasUsed: "21000",
        succeeded: true,
      },
    })

    // Agent attempt rejected
    const agentAttempt = updateHostModel(m, { _tag: "ApproveWalletTx", trigger: "agent" })
    expect(agentAttempt.lastApprovedReceiptId).toBe("")
    expect(agentAttempt.lastPolicyError).toContain("PersonOnlyViolationError")

    // User approves
    const approved = updateHostModel(m, { _tag: "ApproveWalletTx", trigger: "user" })
    expect(approved.lastApprovedReceiptId).toBe("zevm-sim-1")
    expect(approved.walletDrawerOpen).toBe(false)

    // Hard-fail integrity block renders alert screen
    const blocked = updateHostModel(approved, {
      _tag: "IntegrityBlocked",
      uri: "stax://0x1111111111111111111111111111111111111111/bad@1.0.0",
      reason: "IntegrityMismatchError: digest mismatch on /assets/app.js",
    })
    const html = await renderHostModelToHtml(blocked)
    expect(html).toContain("Integrity Verification Failed")
    expect(html).toContain("Zero soft-fail bypasses are permitted")
  })

  it("shares 100% of host logic across Web and Electrobun via pure HostLayers DI", async () => {
    const webPlatform = await Effect.runPromise(
      HostPlatform.pipe(Effect.provide(makeWebHostLayers(ALICE))),
    )
    const desktopPlatform = await Effect.runPromise(
      HostPlatform.pipe(
        Effect.provide(
          makeHostLayers({
            platform: {
              kind: "electrobun",
              origin: "http://127.0.0.1:4173",
              supportsNativeKeychain: true,
              supportsNativeZevm: true,
            },
            account: ALICE,
          }),
        ),
      ),
    )

    expect(webPlatform.kind).toBe("web")
    expect(desktopPlatform.kind).toBe("electrobun")
    expect(desktopPlatform.supportsNativeKeychain).toBe(true)
  })
})
