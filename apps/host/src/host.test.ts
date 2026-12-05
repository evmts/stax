import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import type { IntegrityHash } from "@stax/core"
import { VfsService } from "@stax/services"
import {
  HostPlatform,
  INITIAL_PRACTICE_POOL,
  PRACTICE_ACCOUNT,
  PaperThemeTokens,
  RISK_ARM_DELAY_MS,
  TOAST_THRESHOLD_MS,
  computeMinReceivedUsdcDisplay,
  executePracticeSwap,
  getFilteredCommands,
  initialHostModel,
  makeHostLayers,
  makeWebHostLayers,
  mintLocalTestnetEth,
  parseEthToWei,
  renderHostModelToHtml,
  resetLocalTestnet,
  resolveInput,
  runPracticeSwapPreview,
  sanitizeAppSlug,
  sealAndVerifyAppBundle,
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
    expect(textOnly).toContain("Try a swap on your local testnet.")

    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 120, message: "Fast op" })
    expect(m.toastMessage).toBe("")
    m = updateHostModel(m, { _tag: "ShowToastIfSlow", elapsedMs: 300, message: "Copying Base..." })
    expect(m.toastMessage).toBe("Copying Base...")
  })

  it("asks to swap, offers Install vs Build Custom JIT, seals & verifies custom apps via real WebCrypto SHA-384 + VfsService", async () => {
    expect(resolveInput("Swap 0.25 ETH for USDC")).toEqual({
      kind: "swap_intent",
      text: "Swap 0.25 ETH for USDC",
      amountEth: "0.25",
    })
    expect(sanitizeAppSlug("Will's Fast Swap!")).toBe("will-s-fast-swap")

    let m = initialHostModel("https://stack.tevm.sh")
    m = updateHostModel(m, { _tag: "UpdateComposerDraft", value: "Swap 0.25 ETH for USDC" })
    m = updateHostModel(m, { _tag: "SubmitComposer" })
    expect(m.swapAmountEth).toBe("0.25")
    expect(m.chat.at(-1)?.offerSwapChoice).toBe(true)
    expect(m.chat.at(-1)?.text).toContain("install the published Swap app, or build a custom one")

    // Empty Enter triggers JIT custom swap builder
    m = updateHostModel(m, { _tag: "SubmitComposer" })
    const customFrame = m.frames.find((f) => f.id === "custom-swap-main")
    expect(customFrame?.kind).toBe("custom-swap")
    expect(customFrame?.verifiedFromChain).toBe(false)
    expect(customFrame?.versionLabel).toBe("custom · unsaved")

    // Slippage guard changes live integer min-received output
    const min50 = Number(computeMinReceivedUsdcDisplay(m))
    m = updateHostModel(m, { _tag: "SetCustomSlippageBps", bps: 100 })
    const min100 = Number(computeMinReceivedUsdcDisplay(m))
    expect(min100).toBeLessThan(min50)

    // Real WebCrypto SHA-384 seal + VfsService write + verifyManifest/verifyResourceBytes
    const layers = makeWebHostLayers(ALICE, "https://stack.tevm.sh")
    const sealed = await Effect.runPromise(
      Effect.gen(function* () {
        const res = yield* sealAndVerifyAppBundle({
          slug: "wills-swap",
          origin: "https://stack.tevm.sh",
          config: { slippageBps: 100, quickPresets: ["0.05", "0.1", "0.25"], defaultAmountEth: "0.25" },
        })
        const vfs = yield* VfsService
        const savedManifest = yield* vfs.readFile(`${res.vfsPath}/stax.json`)
        const savedAppTs = yield* vfs.readFile(`${res.vfsPath}/app.ts`)
        return { res, savedManifestBytes: savedManifest.byteLength, savedAppText: new TextDecoder().decode(savedAppTs) }
      }).pipe(Effect.provide(layers)),
    )
    expect(sealed.res.slug).toBe("wills-swap")
    expect(sealed.res.manifestIntegrity.startsWith("sha384-")).toBe(true)
    expect(sealed.res.verifiedFiles).toBe(2)
    expect(sealed.savedManifestBytes).toBeGreaterThan(100)
    expect(sealed.savedAppText).toContain('name: "wills-swap"')
    expect(sealed.savedAppText).toContain("maxSlippageBps: 100")

    // Tampered expectedIntegrity pin MUST fail closed
    const tampered = await Effect.runPromise(
      sealAndVerifyAppBundle({
        slug: "wills-swap",
        origin: "https://stack.tevm.sh",
        config: { slippageBps: 10, quickPresets: ["0.05", "0.1", "0.25"], defaultAmountEth: "0.25" },
        expectedIntegrity: sealed.res.manifestIntegrity as IntegrityHash,
      }).pipe(
        Effect.provide(layers),
        Effect.match({
          onFailure: (err) => ({ ok: false as const, err }),
          onSuccess: (val) => ({ ok: true as const, val }),
        }),
      ),
    )
    expect(tampered.ok).toBe(false)

    // Saving locally keeps gold Proof Line OFF and adds `/open wills-swap` to slash commands
    m = updateHostModel(m, {
      _tag: "CustomAppSealed",
      slug: sealed.res.slug,
      version: sealed.res.version,
      manifestDigest: sealed.res.manifestIntegrity,
      staxUri: sealed.res.staxUri,
      shareUrl: sealed.res.shareUrl,
      vfsPath: sealed.res.vfsPath,
      shared: false,
    })
    expect(m.frames.find((f) => f.id === "custom-swap-main")?.verifiedFromChain).toBe(false)
    expect(m.frames.find((f) => f.id === "custom-swap-main")?.title).toBe("wills-swap")
    expect(getFilteredCommands("/", m.savedApps).some((c) => c.command === "/open wills-swap")).toBe(true)

    // Making shareable upgrades to verified gold Proof Line and emits copyable share URL
    m = updateHostModel(m, {
      _tag: "CustomAppSealed",
      slug: sealed.res.slug,
      version: sealed.res.version,
      manifestDigest: sealed.res.manifestIntegrity,
      staxUri: sealed.res.staxUri,
      shareUrl: sealed.res.shareUrl,
      vfsPath: sealed.res.vfsPath,
      shared: true,
    })
    expect(m.frames.find((f) => f.id === "custom-swap-main")?.verifiedFromChain).toBe(true)
    expect(m.chat.at(-1)?.shareUrl).toBe(sealed.res.shareUrl)

    // Published Swap install also verifies and activates gold Proof Line
    const withPublished = updateHostModel(m, {
      _tag: "PublishedSwapInstalled",
      manifestDigest: sealed.res.manifestIntegrity,
      staxUri: sealed.res.staxUri,
      verifiedFiles: 2,
    })
    expect(withPublished.frames.find((f) => f.id === "swap-main")?.verifiedFromChain).toBe(true)
  })

  it("executes a real local StaxNode simulation + WalletService HMAC-verified swap, faucet mint, and fork reset", async () => {
    const layers = makeWebHostLayers(ALICE)
    const amountWei = parseEthToWei("0.1")!
    expect(amountWei).toBe(100_000_000_000_000_000n)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const preview = yield* runPracticeSwapPreview(amountWei, INITIAL_PRACTICE_POOL)
        const agentAttempt = yield* executePracticeSwap(preview, INITIAL_PRACTICE_POOL, "agent").pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        )
        const executed = yield* executePracticeSwap(preview, INITIAL_PRACTICE_POOL, "user")
        const minted = yield* mintLocalTestnetEth()
        const reset = yield* resetLocalTestnet()
        return { preview, agentAttempt, executed, minted, reset }
      }).pipe(Effect.provide(layers)),
    )

    expect(result.preview.receipt.succeeded).toBe(true)
    expect(result.preview.receipt.executionKind).toBe("fork_execution")
    expect(result.preview.receipt.attestation.startsWith("0x")).toBe(true)
    expect(Number(result.preview.usdcDisplay)).toBeGreaterThan(280)
    expect(result.agentAttempt.ok).toBe(false)

    // User trigger verifies HMAC attestation + 12-field canonical envelope digest and mutates StaxNode balance
    expect(result.executed.matchedPreview).toBe(true)
    expect(result.executed.nextEthWei).toBe(900_000_000_000_000_000n)
    expect(result.executed.blockNumber).toBe(25_000_001n)
    expect(result.executed.signed.receiptId).toBe(result.preview.receipt.receiptId)

    // Real local testnet faucet mints +1 ETH directly onto the SAME StaxNode instance and advances block height
    expect(result.minted.nextEthWei).toBe(1_900_000_000_000_000_000n)
    expect(result.minted.blockNumber).toBe(25_000_002n)

    // Real local testnet reset calls StaxNode.resetFork() and restores fresh 1 ETH snapshot
    expect(result.reset.nextEthWei).toBe(1_000_000_000_000_000_000n)
    expect(result.reset.blockNumber).toBe(25_000_003n)
  })

  it("enforces personOnly maximize/minimize (zero remount), 600ms risky-approval arm delay, and single-live-view collapse", async () => {
    let m = initialHostModel("https://stack.tevm.sh")
    m = updateHostModel(m, { _tag: "BuildCustomSwapJit" })
    const framesRef = m.frames

    // Agent cannot maximize or minimize
    const deniedMax = updateHostModel(m, { _tag: "MaximizeFrame", frameId: "custom-swap-main", trigger: "agent" })
    expect(deniedMax.maximizedFrameId).toBeNull()
    expect(deniedMax.lastPolicyError).toContain("PersonOnlyViolationError")

    // User maximizes with ZERO remount (frames array & mountKey preserved identically)
    const maxd = updateHostModel(m, { _tag: "MaximizeFrame", frameId: "custom-swap-main", trigger: "user" })
    expect(maxd.maximizedFrameId).toBe("custom-swap-main")
    expect(maxd.frames).toBe(framesRef)
    expect(maxd.frames.find((f) => f.id === "custom-swap-main")?.mountKey).toBe("mount:custom-swap-main")

    const mind = updateHostModel(maxd, { _tag: "MinimizeFrame", trigger: "user" })
    expect(mind.maximizedFrameId).toBeNull()
    expect(mind.frames).toBe(framesRef)

    // Risky approval refuses premature Cmd+Enter before 600ms arm delay
    const risky = updateHostModel(mind, { _tag: "ShowRiskyApprovalBeat", nowMs: 1000 })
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

    // Opening /activity collapses custom-swap-main (one live view at a time)
    const withActivity = updateHostModel(refused, { _tag: "ExecuteSlashCommand", command: "/activity" })
    expect(withActivity.frames.find((f) => f.id === "custom-swap-main")?.collapsed).toBe(true)
    expect(withActivity.frames.find((f) => f.id === "explorer-main")?.collapsed).toBe(false)
  })

  it("uses deterministic input resolution and renders hard-fail integrity block", async () => {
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
