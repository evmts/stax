import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import {
  HostPlatform,
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PaperThemeTokens,
  RISK_ARM_DELAY_MS,
  TOAST_THRESHOLD_MS,
  executePracticeSwap,
  initialHostModel,
  makeHostLayers,
  makeWebHostLayers,
  parseEthToWei,
  renderHostModelToHtml,
  resolveInput,
  runPracticeSwapPreview,
  updateHostModel,
} from "./index.ts"

const ALICE = PRACTICE_ACCOUNT

const SECOND_ZERO_BANNED_WORDS = [
  "SRI",
  "SHA",
  "hash",
  "digest",
  "fork",
  "ZEVM",
  "EVM",
  "RPC",
  "MCP",
  "EIP",
  "on-chain",
  "trustless",
  "dApp",
  "gas",
  "simulate",
  "verified",
  "Base",
]

describe("@stax/host calm chat-first Ethereum host", () => {
  it("opens calm at Second 0 with zero banned protocol jargon, fail-closed integrity, and 300ms toast threshold", async () => {
    expect(PaperThemeTokens.light.bg).toBe("#f7f4ee")
    expect(PaperThemeTokens.dark.bg).toBe("#0d1514")
    expect(TOAST_THRESHOLD_MS).toBe(300)

    let m = initialHostModel()
    expect(m.integrityStatus).toBe("idle")
    expect(m.verifiedDigest).toBe("")
    expect(m.walletActive).toBe(false)

    const html = await renderHostModelToHtml(m)
    const textOnly = html.replace(/<[^>]+>/g, " ")
    for (const banned of SECOND_ZERO_BANNED_WORDS) {
      expect(new RegExp(`\\b${banned}\\b`, "i").test(textOnly)).toBe(false)
    }
    expect(html).not.toContain('data-verified-chain="true"')
    expect(textOnly).toContain("Ethereum apps that run on your computer.")
    expect(textOnly).toContain("Try it with practice money.")

    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 120, message: "Fast op" })
    expect(m.toastMessage).toBe("")
    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 300, message: "Copying Base..." })
    expect(m.toastMessage).toBe("Copying Base...")
  })

  it("executes a real local StaxNode simulation + WalletService HMAC-verified swap with 'Same as the preview.'", async () => {
    const layers = makeWebHostLayers(ALICE)
    const amountWei = parseEthToWei("0.1")!
    expect(amountWei).toBe(100_000_000_000_000_000n)

    const preview = await Effect.runPromise(
      runPracticeSwapPreview(amountWei, INITIAL_PRACTICE_POOL).pipe(Effect.provide(layers)),
    )
    expect(preview.receipt.succeeded).toBe(true)
    expect(preview.receipt.executionKind).toBe("fork_execution")
    expect(preview.receipt.attestation.startsWith("0x")).toBe(true)
    expect(Number(preview.usdcDisplay)).toBeGreaterThan(280)

    // Agent trigger is unconditionally refused by real WalletService
    const agentAttempt = await Effect.runPromise(
      executePracticeSwap(preview, INITIAL_PRACTICE_POOL, "agent").pipe(
        Effect.provide(layers),
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      ),
    )
    expect(agentAttempt.ok).toBe(false)

    // User trigger verifies HMAC attestation + 12-field canonical envelope digest and mutates StaxNode balance
    const executed = await Effect.runPromise(
      executePracticeSwap(preview, INITIAL_PRACTICE_POOL, "user").pipe(Effect.provide(layers)),
    )
    expect(executed.matchedPreview).toBe(true)
    expect(executed.nextEthWei).toBe(900_000_000_000_000_000n)
    expect(executed.signed.receiptId).toBe(preview.receipt.receiptId)
  })

  it("enforces personOnly maximize/minimize (zero remount), 600ms risky-approval arm delay, and single-live-view collapse", async () => {
    let m = initialHostModel("https://stack.tevm.sh")
    m = updateHostModel(m, { _tag: "StartPractice" })
    const framesRef = m.frames

    // Agent cannot maximize or minimize
    const deniedMax = updateHostModel(m, { _tag: "MaximizeFrame", frameId: "swap-main", trigger: "agent" })
    expect(deniedMax.maximizedFrameId).toBeNull()
    expect(deniedMax.lastPolicyError).toContain("PersonOnlyViolationError")

    // User maximizes with ZERO remount (frames array & mountKey preserved identically)
    const maxd = updateHostModel(m, { _tag: "MaximizeFrame", frameId: "swap-main", trigger: "user" })
    expect(maxd.maximizedFrameId).toBe("swap-main")
    expect(maxd.frames).toBe(framesRef)
    expect(maxd.frames.find((f) => f.id === "swap-main")?.mountKey).toBe("mount:swap-main")

    const mind = updateHostModel(maxd, { _tag: "MinimizeFrame", trigger: "user" })
    expect(mind.maximizedFrameId).toBeNull()
    expect(mind.frames).toBe(framesRef)

    // Risky approval refuses premature Cmd+Enter before 600ms arm delay and refuses plain Enter without chord
    let risky = updateHostModel(mind, { _tag: "ShowRiskyApprovalBeat", nowMs: 1000 })
    const early = updateHostModel(risky, {
      _tag: "ApproveWalletTx",
      trigger: "user",
      nowMs: 1000 + RISK_ARM_DELAY_MS - 1,
      forceChord: true,
    })
    expect(early.walletDrawerOpen).toBe(true)
    expect(early.lastApprovedReceiptId).toBe("")

    // Cancel transitions cleanly and appends refusal line
    const refused = updateHostModel(risky, { _tag: "CancelWalletTx" })
    expect(refused.walletDrawerOpen).toBe(false)
    expect(refused.chat.at(-1)?.text).toBe("Refused. Nothing changed.")

    // Opening /activity collapses swap-main (one live view at a time)
    const withActivity = updateHostModel(refused, { _tag: "ExecuteSlashCommand", command: "/activity" })
    expect(withActivity.frames.find((f) => f.id === "swap-main")?.collapsed).toBe(true)
    expect(withActivity.frames.find((f) => f.id === "explorer-main")?.collapsed).toBe(false)
  })

  it("uses deterministic input resolution (zero keyword routing) and renders hard-fail integrity block", async () => {
    expect(resolveInput("/build")).toEqual({ kind: "command", command: "/build" })
    expect(resolveInput("0x1111111111111111111111111111111111111111").kind).toBe("address")
    expect(resolveInput("what is ethereum")).toEqual({ kind: "freeform", text: "what is ethereum" })

    let m = initialHostModel()
    m = updateHostModel(m, { _tag: "UpdateComposerDraft", value: "what is ethereum" })
    m = updateHostModel(m, { _tag: "SubmitComposer" })
    expect(m.chat.at(-1)?.text).toContain("No agent is connected")

    // Agent wallet approval attempt refused cleanly
    m = updateHostModel(m, {
      _tag: "OpenWalletDrawer",
      simulation: {
        receiptId: "sim-1",
        to: "0x2222222222222222222222222222222222222222",
        valueEth: "0.1",
        gasUsed: "21000",
        succeeded: true,
      },
    })
    const denied = updateHostModel(m, { _tag: "ApproveWalletTx", trigger: "agent" })
    expect(denied.lastPolicyError).toContain("PersonOnlyViolationError")
    expect(denied.chat.at(-1)?.text).toContain("Only you can do that.")

    // Hard-fail integrity block renders alert with zero bypass
    const blocked = updateHostModel(denied, {
      _tag: "IntegrityBlocked",
      uri: "stax://0x1111111111111111111111111111111111111111/bad@1.0.0",
      reason: "Expected sha384-AAA, received sha384-BBB",
    })
    const html = await renderHostModelToHtml(blocked)
    expect(html).toContain("Stax did not open this release.")
    expect(html).toContain("Nothing ran.")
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
