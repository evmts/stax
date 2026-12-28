import { describe, expect, it, mock, spyOn } from "bun:test"
import { Effect } from "effect"
import type { IntegrityHash } from "@stax/core"
import { ExecutionEngineLocal } from "@stax/node/engine-local"
import { createStaxMcpServer } from "@stax/mcp"
import { VfsService } from "@stax/services"
import {
  HostPlatform,
  INITIAL_PRACTICE_POOL,
  MCP_TOOLS_LIST_REQUEST,
  PRACTICE_ACCOUNT,
  PRACTICE_SWAP_CONTRACT,
  PRACTICE_TIP_CONTRACT,
  PaperThemeTokens,
  RISK_ARM_DELAY_MS,
  TOAST_THRESHOLD_MS,
  computeMinReceivedUsdcDisplay,
  executePracticeSwap,
  formatMcpCommand,
  getFilteredCommands,
  initialHostModel,
  makeHostLayers,
  makeSimulatorPreset,
  makeWebHostLayers,
  mintLocalTestnetEth,
  parseEthToWei,
  quoteEthForUsdcMicro,
  renderHostModelToHtml,
  resetLocalTestnet,
  resolveInput,
  runArbitraryTxSimulation,
  runPracticeSwapPreview,
  sanitizeAppSlug,
  sealAndVerifyAppBundle,
  updateHostModel,
} from "./index.ts"
import { generateCustomSwapSource } from "./jit-helpers.ts"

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

describe("JIT swap helpers", () => {
  it("collapses punctuation runs before applying the 40-character slug limit", () => {
    // Truncating the raw name first would drop the trailing "b".
    expect(sanitizeAppSlug(`a${"!".repeat(50)}b`)).toBe("a-b")
    // A separator left at the 40-character boundary is trimmed.
    expect(sanitizeAppSlug(`${"a".repeat(39)}!!!b`)).toBe("a".repeat(39))
  })

  it("preserves fractional-percent slippage in generated custom swap source", () => {
    const source = generateCustomSwapSource("precise-swap", {
      slippageBps: 105,
      quickPresets: ["0.05", "0.1"],
      defaultAmountEth: "0.1",
    })
    expect(source.split("\n")).toContain("  maxSlippageBps: 105, // 1.05%")
  })
})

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
    const layers = makeWebHostLayers(ALICE, ExecutionEngineLocal, "https://stack.tevm.sh")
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
    const layers = makeWebHostLayers(ALICE, ExecutionEngineLocal)
    const amountWei = parseEthToWei("0.1")!
    expect(amountWei).toBe(100_000_000_000_000_000n)

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const preview = yield* runPracticeSwapPreview(amountWei)
        const agentAttempt = yield* executePracticeSwap(preview, "agent").pipe(
          Effect.match({
            onFailure: (error) => ({ ok: false as const, error }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        )
        const executed = yield* executePracticeSwap(preview, "user")
        const minted = yield* mintLocalTestnetEth()
        const reset = yield* resetLocalTestnet()
        return { preview, agentAttempt, executed, minted, reset }
      }).pipe(Effect.provide(layers)),
    )

    expect(result.preview.receipt.succeeded).toBe(true)
    expect(result.preview.gasUsedDisplay).toBe(result.preview.receipt.gasUsed.toLocaleString("en-US"))
    expect(result.preview.blockNumberDisplay).toBe(BigInt(result.preview.trace.blockNumber).toLocaleString("en-US"))
    // The receipt comes from a real ZEVM execution on the local development chain.
    expect(result.preview.receipt.executionKind).toBe("local_evm")
    expect(result.preview.receipt.trustTier).toBe("T0")
    expect(result.preview.receipt.stateOverridden).toBe(false)
    expect(result.preview.receipt.attestation.startsWith("0x")).toBe(true)
    // The router's real return value equals the constant-product quote on genesis reserves.
    expect(result.preview.expectedOutUsdcMicro).toBe(quoteEthForUsdcMicro(amountWei, INITIAL_PRACTICE_POOL))
    expect(Number(result.preview.usdcDisplay)).toBeGreaterThan(280)
    // Real gas for deposit + transfer + pool swap: far above a plain 21,000 gas transfer.
    expect(result.preview.receipt.gasUsed).toBeGreaterThan(60_000n)
    expect(result.preview.receipt.gasUsed).toBeLessThan(185_000n)
    expect(result.agentAttempt.ok).toBe(false)

    // User trigger verifies the attestation and envelope digest, then StaxNode executes the
    // transaction and commits its state: ETH out (value plus gas), USDC in, reserves moved.
    expect(result.executed.matchedPreview).toBe(true)
    expect(result.executed.feeWei).toBeGreaterThan(0n)
    expect(result.executed.nextEthWei).toBe(900_000_000_000_000_000n - result.executed.feeWei)
    expect(result.executed.nextPool.userUsdcMicro).toBe(
      INITIAL_PRACTICE_POOL.userUsdcMicro + result.preview.expectedOutUsdcMicro,
    )
    expect(result.executed.nextPool.ethReserveWei).toBe(INITIAL_PRACTICE_POOL.ethReserveWei + amountWei)
    expect(result.executed.nextPool.usdcReserveMicro).toBe(
      INITIAL_PRACTICE_POOL.usdcReserveMicro - result.preview.expectedOutUsdcMicro,
    )
    expect(result.executed.nextPool.nonce).toBe(1)
    expect(result.executed.blockNumber).toBe(25_000_001n)
    expect(result.executed.signed.receiptId).toBe(result.preview.receipt.receiptId)

    // The faucet mints +1 ETH onto the SAME StaxNode instance and mines a block
    expect(result.minted.nextEthWei).toBe(result.executed.nextEthWei + 1_000_000_000_000_000_000n)
    expect(result.minted.blockNumber).toBe(25_000_002n)

    // Reset calls StaxNode.resetFork() and restores the genesis 1 ETH state
    expect(result.reset.nextEthWei).toBe(1_000_000_000_000_000_000n)
    expect(result.reset.blockNumber).toBe(25_000_003n)
  })

  it("reports a resimulated tip as a tip and a resimulated swap as a swap", async () => {
    // The web engine inlines its wasm through a Vite-only import suffix, so Bun runs the
    // runtime on the local engine instead.
    mock.module("@stax/node/engine-web", () => ({ ExecutionEngineWeb: ExecutionEngineLocal }))
    const { createLazyHostRuntime } = await import("./runtime.ts")
    const runtime = await createLazyHostRuntime("https://stack.tevm.sh")
    try {
      expect(await runtime.resimulateActivePreview()).toBeNull()

      await runtime.previewSwap(parseEthToWei("0.01")!, true)
      const tip = await runtime.resimulateActivePreview({ amountEth: "0.02" })
      expect(tip?.isTip).toBe(true)
      expect(tip?.preview.tx.to).toBe(PRACTICE_TIP_CONTRACT)
      expect(tip?.preview.ethDisplay).toBe("0.02")
      expect(tip?.preview.trace.runNumber).toBe(2)

      await runtime.previewSwap(parseEthToWei("0.01")!, false)
      const swap = await runtime.resimulateActivePreview({ amountEth: "0.02" })
      expect(swap?.isTip).toBe(false)
      expect(swap?.preview.tx.to).toBe(PRACTICE_SWAP_CONTRACT)
      expect(swap?.preview.expectedOutUsdcMicro).toBeGreaterThan(0n)
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps background quotes read-only and takes a fresh preview after a swap", async () => {
    mock.module("@stax/node/engine-web", () => ({ ExecutionEngineWeb: ExecutionEngineLocal }))
    const { createLazyHostRuntime } = await import("./runtime.ts")
    const runtime = await createLazyHostRuntime("https://stack.tevm.sh")
    try {
      const amount = parseEthToWei("0.1")!
      const quote = await runtime.quoteSwap(amount)
      expect(quote).toBe(quoteEthForUsdcMicro(amount, INITIAL_PRACTICE_POOL))
      expect(await runtime.readPool()).toEqual(INITIAL_PRACTICE_POOL)
      expect(runtime.hasActivePreview()).toBe(false)
      expect(await runtime.signActivePreview("user")).toBeNull()

      const first = await runtime.previewSwap(amount, false)
      // A failed quote must leave the selected preview untouched.
      await expect(runtime.quoteSwap(parseEthToWei("2")!)).rejects.toBeDefined()
      const settlement = await runtime.signActivePreview("user")
      expect(settlement?.preview).toBe(first)
      const next = await runtime.previewSwap(amount, false)
      expect(next.expectedOutUsdcMicro).toBe(quoteEthForUsdcMicro(amount, settlement!.executed.nextPool))
      expect(next.expectedOutUsdcMicro).toBeLessThan(quote)
      expect(next.receipt.receiptId).not.toBe(first.receipt.receiptId)
    } finally {
      await runtime.dispose()
    }
  })

  it("keeps a newer preview active when an earlier approval finishes", async () => {
    mock.module("@stax/node/engine-web", () => ({ ExecutionEngineWeb: ExecutionEngineLocal }))
    const { createLazyHostRuntime } = await import("./runtime.ts")
    const practice = await import("./practice.ts")
    const runtime = await createLazyHostRuntime("https://stack.tevm.sh")
    const execute = practice.executePracticeSwap
    const committed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    // Hold the real execution result until the user has opened another preview.
    const pending = spyOn(practice, "executePracticeSwap").mockImplementationOnce((preview, trigger) =>
      execute(preview, trigger).pipe(
        Effect.tap(() => Effect.promise(() => {
          committed.resolve()
          return release.promise
        })),
      ),
    )
    try {
      const first = await runtime.previewSwap(parseEthToWei("0.01")!, false)
      const signing = runtime.signActivePreview("user")
      await Promise.race([committed.promise, signing])
      await runtime.previewSwap(parseEthToWei("0.02")!, true)
      release.resolve()
      expect((await signing)?.preview).toBe(first)
      expect(runtime.hasActivePreview()).toBe(true)
      const next = await runtime.resimulateActivePreview()
      expect(next?.isTip).toBe(true)
      expect(next?.preview.ethDisplay).toBe("0.02")
      expect((await runtime.signActivePreview("user"))?.preview).toBe(next?.preview)
      expect(runtime.hasActivePreview()).toBe(false)
    } finally {
      release.resolve()
      pending.mockRestore()
      await runtime.dispose()
    }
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
      HostPlatform.pipe(Effect.provide(makeWebHostLayers(ALICE, ExecutionEngineLocal))),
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
            engineLayer: ExecutionEngineLocal,
          }),
        ),
      ),
    )

    expect(webPlatform.kind).toBe("web")
    expect(desktopPlatform.kind).toBe("electrobun")
    expect(desktopPlatform.supportsNativeKeychain).toBe(true)
  })

  it("prints an agent CLI registration for each client and a CLI check that the real MCP endpoint answers", async () => {
    const endpoint = "http://127.0.0.1:4177/api/mcp"
    expect(formatMcpCommand("claude", endpoint)).toBe(`claude mcp add stax --transport http ${endpoint}`)
    expect(formatMcpCommand("codex", endpoint)).toBe(`codex mcp add stax --url ${endpoint}`)
    expect(formatMcpCommand("antigravity", endpoint)).toBe(`agy mcp add stax ${endpoint}`)

    // No Stax package is on npm, and the npm name `stax` belongs to an unrelated project.
    const cli = formatMcpCommand("cli", endpoint)
    expect(cli).not.toMatch(/\b(?:bunx|npx|pnpx|dlx)\b/)
    const [, body, url] = cli.match(/^curl -sS -X POST -H 'content-type: application\/json' -d '([^']+)' '([^']+)'$/) ?? []
    expect(body).toBe(MCP_TOOLS_LIST_REQUEST)
    expect(url).toBe(endpoint)

    // Send exactly what the command sends to the server the local host mounts at /api/mcp.
    const server = createStaxMcpServer({ workspaceRoot: process.cwd(), allowUnauthenticatedLocalDev: true })
    const response = await server.handleHttpRequest(
      new Request(url ?? "", { method: "POST", headers: { "content-type": "application/json" }, body: body ?? "" }),
    )
    expect(response.status).toBe(200)
    const reply = (await response.json()) as { result: { tools: ReadonlyArray<{ name: string }> } }
    expect(reply.result.tools.map((tool) => tool.name)).toEqual(["run"])

    // The endpoint stays one shell argument whatever it contains.
    expect(formatMcpCommand("cli", "http://h/mcp?a=1&b='2'")).toEndWith(" 'http://h/mcp?a=1&b='\\''2'\\'''")
  })

  it("routes 2-way chat to a connected agent with streaming deltas and supports full trace inspection, resimulate, and /simulate ABI workbench", async () => {
    let m = initialHostModel()
    m = updateHostModel(m, {
      _tag: "BridgeDetected",
      available: true,
      detectedClis: ["claude", "codex"],
      mcpEndpoint: "http://127.0.0.1:4177/api/mcp",
    })
    m = updateHostModel(m, {
      _tag: "AgentStatusUpdated",
      connected: true,
      agentName: "Claude Code",
      mode: "local-cli",
    })
    expect(m.agentBridgeAvailable).toBe(true)
    expect(m.agentConnected).toBe(true)
    expect(m.agentName).toBe("Claude Code")

    // Freeform message routes to connected agent instead of saying "No agent is connected"
    m = updateHostModel(m, { _tag: "UpdateComposerDraft", value: "Explain USDC storage slot diffs" })
    m = updateHostModel(m, { _tag: "SubmitComposer" })
    expect(m.chat.at(-1)?.role).toBe("user")

    // Streaming delta updates live draft, then final agent message appends an agent turn
    m = updateHostModel(m, {
      _tag: "AgentStreamDelta",
      messageId: "agent-msg-1",
      agentName: "Claude Code",
      delta: "USDC balances live at ",
    })
    m = updateHostModel(m, {
      _tag: "AgentStreamDelta",
      messageId: "agent-msg-1",
      agentName: "Claude Code",
      delta: "slot 9.",
    })
    expect(m.agentStreamingText).toBe("USDC balances live at slot 9.")

    m = updateHostModel(m, {
      _tag: "AgentMessageReceived",
      id: "agent-msg-1",
      agentName: "Claude Code",
      text: "USDC balances live at slot 9.",
    })
    expect(m.agentTyping).toBe(false)
    expect(m.agentStreamingText).toBe("")
    expect(m.chat.at(-1)?.role).toBe("agent")
    expect(m.chat.at(-1)?.text).toContain("slot 9")
    const afterAgentHtml = await renderHostModelToHtml(m)
    expect(afterAgentHtml).not.toContain("data-recommendation=")

    // Previewing a real local testnet swap populates full trace (tokens, storage slots, calldata, logs, WhatsABI)
    const layers = makeWebHostLayers(ALICE, ExecutionEngineLocal)
    const preview1 = await Effect.runPromise(
      runPracticeSwapPreview(parseEthToWei("0.1")!, undefined, {
        slippageBps: 50,
        runNumber: 1,
      }).pipe(Effect.provide(layers)),
    )
    expect(preview1.trace.runNumber).toBe(1)
    expect(preview1.trace.tokenChanges.length).toBeGreaterThanOrEqual(2)
    expect(preview1.trace.storageDiffs.length).toBeGreaterThanOrEqual(3)
    expect(preview1.trace.decodedCall.functionName).toBe("exactInputSingle")
    expect(preview1.trace.whatsAbi.selectorCount).toBeGreaterThanOrEqual(1)

    // Resimulating with overrides increments runNumber and reflects updated value
    const preview2 = await Effect.runPromise(
      runPracticeSwapPreview(parseEthToWei("0.25")!, undefined, {
        slippageBps: 50,
        runNumber: 2,
        overrides: { gasLimit: 300_000n, blockNumber: 25_000_042n },
      }).pipe(Effect.provide(layers)),
    )
    expect(preview2.trace.runNumber).toBe(2)
    expect(preview2.trace.gasLimit).toBe("300,000")
    expect(preview2.trace.blockNumber).toBe("25000042")

    // Opening trace inspector inside approval sheet + /simulate workbench renders cleanly
    m = updateHostModel(m, {
      _tag: "OpenWalletDrawer",
      simulation: {
        receiptId: preview1.receipt.receiptId,
        to: preview1.tx.to,
        valueEth: "0.1",
        gasUsed: preview1.receipt.gasUsed.toString(),
        succeeded: true,
        funds: "practice",
        kind: "swap",
        trace: preview1.trace,
        traceOpen: true,
        traceTab: "storage",
      },
    })
    const approvalHtml = await renderHostModelToHtml(m)
    expect(approvalHtml).toContain("Resimulate")
    expect(approvalHtml).toContain("Storage")

    m = updateHostModel(m, { _tag: "OpenSimulatorWorkbench" })
    m = updateHostModel(m, { _tag: "SimulatorTraceReceived", trace: preview1.trace })
    m = updateHostModel(m, { _tag: "SimulatorTraceReceived", trace: preview2.trace })
    const simHtml = await renderHostModelToHtml(m)
    expect(simHtml).toContain("Uniswap V3 Swap")
    expect(simHtml).toContain("WhatsABI")
    expect(simHtml).toContain("Run #1")
    expect(simHtml).toContain("exactInputSingle")
    expect(simHtml).toContain("data-flow-schematic")
    expect(simHtml).toContain("data-call-waterfall")
    expect(simHtml).toContain("data-run-diff")

    // What-if OOG + idempotent 5x size chip + Expanded 2-pane studio mode + Copy cast call
    m = updateHostModel(m, { _tag: "ApplySimulatorWhatIf", kind: "whale-5x" })
    expect(m.simulator.valueEth).toBe("0.5")
    m = updateHostModel(m, { _tag: "ApplySimulatorWhatIf", kind: "whale-5x" })
    expect(m.simulator.valueEth).toBe("0.5")
    m = updateHostModel(m, { _tag: "ApplySimulatorWhatIf", kind: "oog" })
    expect(m.simulator.gasLimit).toBe("30000")
    expect(m.simulator.overridesOpen).toBe(true)
    m = updateHostModel(m, { _tag: "SelectSimulatorTab", tab: "calldata" })
    m = updateHostModel(m, { _tag: "MaximizeFrame", frameId: "simulator-main", trigger: "user" })
    const expandedHtml = await renderHostModelToHtml(m)
    expect(expandedHtml).toContain('data-expanded="true"')
    expect(expandedHtml).toContain("What-if state overrides")
    expect(expandedHtml).toContain("Copy cast call")
  })

  it("every Simulator Studio preset executes real EVM bytecode on the local chain", async () => {
    const layers = makeWebHostLayers(ALICE, ExecutionEngineLocal)
    const run = (preset: string, overrides?: { readonly gasLimit?: bigint; readonly customBytecode?: string }) => {
      const p = makeSimulatorPreset(preset)
      return Effect.runPromise(
        runArbitraryTxSimulation({
          to: p.to,
          calldata: p.calldata,
          valueWei: p.valueEth === "0" ? 0n : parseEthToWei(p.valueEth)!,
          gasLimit: overrides?.gasLimit ?? BigInt(p.gasLimit),
          signatureHint: p.signature,
          ...(overrides?.customBytecode !== undefined
            ? { customBytecode: overrides.customBytecode }
            : p.bytecodeInput
              ? { customBytecode: p.bytecodeInput }
              : {}),
        }).pipe(Effect.provide(layers)),
      )
    }

    const swap = await run("swap")
    expect(swap.receipt.succeeded).toBe(true)
    expect(swap.receipt.executionKind).toBe("local_evm")
    expect(swap.trace.callTrace.map((f) => `${f.depth}:${f.callType}:${f.contractShort}.${f.functionName}`)).toEqual([
      "0:CALL:SwapRouter02.exactInputSingle",
      "1:CALL:WETH9.deposit",
      "1:CALL:WETH9.transfer",
      "1:CALL:Pool.swap",
      "2:STATICCALL:WETH9.balanceOf",
      "2:CALL:USDC.transfer",
    ])
    expect(swap.trace.logs.map((l) => l.eventName)).toEqual(["Deposit", "Transfer", "Transfer", "Swap"])
    expect(swap.trace.storageDiffs.map((d) => d.slotLabel).some((l) => l.startsWith("reserveUsdc"))).toBe(true)
    const swapUsdcIn = swap.trace.tokenChanges.find((c) => c.account === ALICE && c.symbol === "USDC")!
    expect(swapUsdcIn.deltaRaw).toBe(quoteEthForUsdcMicro(parseEthToWei("0.1")!, INITIAL_PRACTICE_POOL).toString())

    const approve = await run("risky-approve")
    expect(approve.receipt.succeeded).toBe(true)
    expect(approve.trace.logs.map((l) => l.eventName)).toEqual(["Approval"])
    expect(approve.trace.warnings.some((w) => /^Unlimited USDC approval/.test(w))).toBe(true)
    expect(approve.trace.warnings.some((w) => /unverified contract/.test(w))).toBe(true)
    expect(approve.trace.storageDiffs).toHaveLength(1)
    expect(approve.trace.storageDiffs[0]!.slotLabel).toContain("allowances[")
    expect(approve.trace.storageDiffs[0]!.decodedAfter).toBe("unlimited USDC")

    const transfer = await run("usdc-transfer")
    expect(transfer.receipt.succeeded).toBe(true)
    expect(transfer.trace.tokenChanges.map((c) => c.deltaRaw).sort()).toEqual(["-100000000", "100000000"])
    expect(transfer.trace.tokenChanges.find((c) => c.account === ALICE)!.beforeRaw).toBe("250000000")
    expect(transfer.trace.storageDiffs).toHaveLength(2)

    const unlisted = await run("unverified-token")
    expect(unlisted.receipt.succeeded).toBe(true)
    expect(unlisted.trace.warnings.some((w) => /NOT on any popular token list/.test(w))).toBe(true)
    expect(unlisted.trace.whatsAbi.selectors.some((x) => x.selector === "0xa9059cbb")).toBe(true)

    const deposit = await run("weth-deposit")
    expect(deposit.receipt.succeeded).toBe(true)
    expect(deposit.trace.logs.map((l) => l.eventName)).toEqual(["Deposit"])
    expect(deposit.trace.tokenChanges.map((c) => `${c.symbol}:${c.deltaRaw}`).sort()).toEqual(
      ["ETH:-250000000000000000", "ETH:250000000000000000", "WETH:250000000000000000"].sort(),
    )

    // Gas differs per preset because the EVM ran different code, not because of a table.
    const gas = [swap, approve, transfer, unlisted, deposit].map((r) => r.receipt.gasUsed)
    expect(new Set(gas.map(String)).size).toBe(gas.length)

    // What-if: 30,000 gas really runs out, and the suggested limit comes from a second real run.
    const oog = await run("swap", { gasLimit: 30_000n })
    expect(oog.receipt.succeeded).toBe(false)
    expect(oog.receipt.gasUsed).toBe(30_000n)
    expect(oog.receipt.stateOverridden).toBe(false)
    expect(oog.trace.suggestedFix?.kind).toBe("gas")
    expect(Number(oog.trace.suggestedFix!.value)).toBe(Math.ceil((Number(swap.receipt.gasUsed) * 1.2) / 1000) * 1000)

    // What-if: overriding the target with bytecode that reverts really executes that bytecode,
    // and the resulting receipt is marked overridden so no wallet will sign it.
    const reverted = await run("swap", { customBytecode: "0x60006000fd" })
    expect(reverted.receipt.succeeded).toBe(false)
    expect(reverted.receipt.stateOverridden).toBe(true)
    expect(reverted.trace.revertReason).toBe("Execution reverted without a reason.")
    expect(reverted.trace.callTrace).toHaveLength(1)
  })
})
