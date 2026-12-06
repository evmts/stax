import { describe, expect, it } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import * as VoltaireAbiRef from "@tevm/voltaire/Abi"
import * as VoltaireBytecodeRef from "@tevm/voltaire/Bytecode"
import { NodeReadError } from "@stax/core"
import {
  EnvelopeMismatchError,
  WalletService,
  WalletServiceMemory,
  verifySimulationAttestation,
} from "@stax/services"
import {
  EpochStateCache,
  SEEDED_CONTRACT_BYTECODES,
  StaxNode,
  StaxNodeLayer,
  TevmBaseCommonLayer,
  buildFullSimulationTrace,
  computeSelector,
  decodeCalldataAuto,
  deriveMappingSlot,
  deriveNestedMappingSlot,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  extractWhatsAbi,
  formatImmutableCacheKey,
  routeNodeRead,
  type NodeReadRequest,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"
const FINALIZED_CONTRACT = "0x3333333333333333333333333333333333333333"
const FORK_CONTRACT = "0x4444444444444444444444444444444444444444"
const REVERT_CONTRACT = "0x5555555555555555555555555555555555555555"

describe("@stax/node unified Tevm + Voltaire node layer", () => {
  it("exports canonical @tevm/effect BaseCommon layer", () => {
    expect(TevmBaseCommonLayer).toBeDefined()
  })

  it("property: fork mode NEVER leaks mutable accounts or post-fork blocks to upstream_rpc", () => {
    const forkBlock = 25_000_000n
    for (const inImm of [false, true]) {
      for (const inEp of [false, true]) {
        const mutTarget = routeNodeRead(
          { kind: "mutable_account", address: ALICE },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(mutTarget).not.toBe("upstream_rpc")
        expect(mutTarget).not.toBe("minimal_indexer")
        expect(mutTarget).toBe(inEp ? "lru_cache" : "fork_engine")

        const aboveFork = routeNodeRead(
          { kind: "block_by_number", blockNumber: forkBlock + 5n },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(aboveFork).not.toBe("upstream_rpc")
        expect(aboveFork).toBe(inEp ? "lru_cache" : "fork_engine")

        const atOrBelowFork = routeNodeRead(
          { kind: "block_by_number", blockNumber: forkBlock },
          { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 1, inImmutableCache: inImm, inEpochCache: inEp },
        )
        expect(atOrBelowFork).toBe(inImm ? "lru_cache" : "upstream_rpc")
      }
    }

    const histReq: NodeReadRequest = { kind: "address_history", address: ALICE }
    expect(
      routeNodeRead(histReq, { mode: "trusted_fork", forkBlockNumber: forkBlock, epoch: 0, inImmutableCache: true, inEpochCache: true }),
    ).toBe("minimal_indexer")
  })

  it("preserves immutable finalized bytecode keyed by (chainId, blockNumber, address) while clearing fork-local deployBytecode on advanceEpoch / resetFork (Astra M11)", async () => {
    // Persistent immutable cache keys are namespaced by `${chainId}:${blockNumber}:${address}`
    const kBase = formatImmutableCacheKey(8453, 25_000_000n, FINALIZED_CONTRACT)
    const kMainnet = formatImmutableCacheKey(1, 25_000_000n, FINALIZED_CONTRACT)
    const kOtherBlock = formatImmutableCacheKey(8453, 25_000_001n, FINALIZED_CONTRACT)
    expect(kBase).toBe(`8453:25000000:${FINALIZED_CONTRACT.toLowerCase()}`)
    expect(kBase).not.toBe(kMainnet)
    expect(kBase).not.toBe(kOtherBlock)

    const rawCache = new EpochStateCache()
    rawCache.setImmutable(kBase, "0x6080604052")
    rawCache.setImmutable(kMainnet, "0x60016002")
    expect(rawCache.getImmutable(kBase)).toBe("0x6080604052")
    expect(rawCache.getImmutable(kMainnet)).toBe("0x60016002")

    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        // Deploy fork-local contract -> lives ONLY in fork-scoped mutable state, NEVER immutable cache
        yield* node.deployBytecode(FORK_CONTRACT, "0x60006000")
        const forkRead1 = yield* node.getBytecode(FORK_CONTRACT)
        expect(forkRead1.bytecode).toBe("0x60006000")
        expect(forkRead1.target).toBe("fork_engine")

        // First read of account populates epoch cache
        const a1 = yield* node.getAccount(ALICE)
        expect(a1.target).toBe("fork_engine")
        const a2 = yield* node.getAccount(ALICE)
        expect(a2.target).toBe("lru_cache")

        // Advance epoch (via setBalance or advanceEpoch) -> mutable cache AND fork-local deployBytecode clear,
        // while pre-fork finalized bytecode persists in immutable lru_cache!
        yield* node.setBalance(ALICE, 5_000_000_000_000_000_000n)
        const a3 = yield* node.getAccount(ALICE)
        expect(a3.target).toBe("fork_engine")
        expect(a3.balanceWei).toBe(5_000_000_000_000_000_000n)

        const forkAfterEpoch = yield* node.getBytecode(FORK_CONTRACT)
        expect(forkAfterEpoch.bytecode).toBe("0x")
        expect(forkAfterEpoch.target).toBe("fork_engine")

        const finalizedCode = yield* node.getBytecode(FINALIZED_CONTRACT)
        expect(finalizedCode.bytecode).toBe("0x6080604052")
        expect(finalizedCode.target).toBe("lru_cache")

        // Also verify explicit advanceEpoch() and resetFork() clear fork-local bytecode
        yield* node.deployBytecode(FORK_CONTRACT, "0x6001")
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x6001")
        yield* node.advanceEpoch()
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x")

        yield* node.deployBytecode(FORK_CONTRACT, "0x6002")
        yield* node.resetFork()
        expect((yield* node.getBytecode(FORK_CONTRACT)).bytecode).toBe("0x")
        expect((yield* node.getBytecode(FINALIZED_CONTRACT)).bytecode).toBe("0x6080604052")
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            forkBlockNumber: 25_000_000n,
            initialAccounts: {
              [ALICE]: { balanceWei: 1_000_000_000_000_000_000n, nonce: 0 },
              [FINALIZED_CONTRACT]: { balanceWei: 0n, bytecode: "0x6080604052" },
            },
          }),
        ),
      ),
    )
  })

  it("integrates simulateTransaction / simulateBeforeSign with WalletService end-to-end, detects always-reverting bytecode, emits HMAC attestation, and blocks tampered/invalid inputs (Astra H3, H4 + Fable H5, M7)", async () => {
    const now = 1_765_000_000_000
    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        const wallet = yield* WalletService

        const validTx = {
          chainId: 8453,
          from: ALICE,
          to: BOB,
          data: "0x",
          valueWei: 500_000_000_000_000_000n,
          nonce: 0,
          gasLimit: 21_000n,
        }
        const okReceipt = yield* node.simulateTransaction(validTx, now)
        expect(okReceipt.succeeded).toBe(true)
        expect(okReceipt.executionKind).toBe("fork_execution")
        expect(okReceipt.blockHash).toMatch(/^0x[0-9a-f]{64}$/)
        expect(okReceipt.envelopeDigest).toMatch(/^0x[0-9a-f]{64}$/)
        expect(okReceipt.expiresAt).toBe(now + 60_000)
        expect(yield* Effect.promise(() => verifySimulationAttestation(okReceipt))).toBe(true)

        const signed = yield* wallet.signTransaction({
          tx: validTx,
          simulation: okReceipt,
          trigger: "user",
          nowMs: now,
        })
        expect(signed.receiptId).toBe(okReceipt.receiptId)
        expect(signed.canonicalEnvelopeDigest).toBe(okReceipt.envelopeDigest)

        // Mismatched tx.from rejected with EnvelopeMismatchError
        const wrongFromExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: { ...validTx, from: BOB },
            simulation: okReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(wrongFromExit)).toBe(true)
        if (Exit.isFailure(wrongFromExit)) {
          expect(Cause.squash(wrongFromExit.cause)).toBeInstanceOf(EnvelopeMismatchError)
        }

        // Overdraft tx fails simulation -> WalletService MUST refuse to sign
        const overdraftTx = { ...validTx, valueWei: 99_000_000_000_000_000_000n }
        const failReceipt = yield* node.simulateBeforeSign(overdraftTx, now)
        expect(failReceipt.succeeded).toBe(false)
        const signExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: overdraftTx,
            simulation: failReceipt,
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(signExit)).toBe(true)

        // Tampering failed receipt (`succeeded: false -> true`) invalidates HMAC attestation -> refused!
        const tamperedExit = yield* Effect.exit(
          wallet.signTransaction({
            tx: overdraftTx,
            simulation: { ...failReceipt, succeeded: true },
            trigger: "user",
            nowMs: now,
          }),
        )
        expect(Exit.isFailure(tamperedExit)).toBe(true)

        // Wrong chainId fails simulation -> succeeded: false
        const wrongChainReceipt = yield* node.simulateTransaction({ ...validTx, chainId: 1 }, now)
        expect(wrongChainReceipt.succeeded).toBe(false)

        // Always-reverting bytecode (0xfd, 0xfe, 0x60006000fd) returns succeeded: false!
        for (const revertCode of ["0xfd", "0xfe", "0x60006000fd"]) {
          yield* node.deployBytecode(REVERT_CONTRACT, revertCode)
          const revertTx = { ...validTx, to: REVERT_CONTRACT, data: "0x12345678", gasLimit: 100_000n }
          const revReceipt = yield* node.simulateTransaction(revertTx, now)
          expect(revReceipt.succeeded).toBe(false)
          const revSign = yield* Effect.exit(
            wallet.signTransaction({
              tx: revertTx,
              simulation: revReceipt,
              trigger: "user",
              nowMs: now,
            }),
          )
          expect(Exit.isFailure(revSign)).toBe(true)
        }

        // NaN / Infinity numeric fields rejected by simulateTransaction with NodeReadError
        for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY]) {
          const badNonceExit = yield* Effect.exit(
            node.simulateTransaction({ ...validTx, nonce: badNum }, now),
          )
          expect(Exit.isFailure(badNonceExit)).toBe(true)
          if (Exit.isFailure(badNonceExit)) {
            expect(Cause.squash(badNonceExit.cause)).toBeInstanceOf(NodeReadError)
          }
          const badChainExit = yield* Effect.exit(
            node.simulateTransaction({ ...validTx, chainId: badNum }, now),
          )
          expect(Exit.isFailure(badChainExit)).toBe(true)
        }
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            initialAccounts: { [ALICE]: { balanceWei: 2_000_000_000_000_000_000n } },
          }),
        ),
        Effect.provide(WalletServiceMemory(ALICE)),
      ),
    )
  })

  it("auto-encodes/decodes ABI via Voltaire, extracts WhatsABI from EVM bytecode, derives Solidity mapping slots, and traces full token/storage/log diffs", async () => {
    // 1. Voltaire ABI auto-encode & decode (ERC-20 approve + Uniswap V3 exactInputSingle)
    const usdcAddr = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
    const routerAddr = "0x2626664c2603336e57b271c5c0b26f421741e481"
    const wethAddr = "0x4200000000000000000000000000000000000006"

    expect(computeSelector("approve(address,uint256)")).toBe("0x095ea7b3")
    const encodedApprove = encodeCalldataAuto("approve(address spender, uint256 amount)", [
      routerAddr,
      "1000000",
    ])
    expect(encodedApprove.selector).toBe("0x095ea7b3")
    const decodedApprove = decodeCalldataAuto(encodedApprove.calldata)
    expect(decodedApprove.functionName).toBe("approve")
    expect(decodedApprove.abiSource).toBe("known-abi")
    expect(decodedApprove.params).toHaveLength(2)
    expect(decodedApprove.params[0]!.value.toLowerCase()).toBe(routerAddr)

    const swapCalldata = encodeUniswapV3ExactInputSingle({
      tokenIn: wethAddr,
      tokenOut: usdcAddr,
      fee: 500,
      recipient: ALICE,
      amountIn: 100_000_000_000_000_000n,
      amountOutMinimum: 247_500_000n,
      sqrtPriceLimitX96: 0n,
    })
    expect(swapCalldata.slice(0, 10)).toBe("0x04e45aaf")
    const decodedSwap = decodeCalldataAuto(swapCalldata)
    expect(decodedSwap.functionName).toBe("exactInputSingle")
    expect(decodedSwap.params.length).toBeGreaterThanOrEqual(7)

    // Differential byte-for-byte equivalence check vs @tevm/voltaire/Abi reference implementation
    const toHexRef = (b: Uint8Array) =>
      `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`
    const refApproveAbi = VoltaireAbiRef.Abi(
      VoltaireAbiRef.parseHumanReadable(["function approve(address spender, uint256 amount)"]) as never,
    )
    const refApproveHex = toHexRef(refApproveAbi.encode("approve" as never, [routerAddr, 1_000_000n] as never) as Uint8Array)
    expect(encodedApprove.calldata.toLowerCase()).toBe(refApproveHex.toLowerCase())

    const refSwapAbi = VoltaireAbiRef.Abi(
      VoltaireAbiRef.parseHumanReadable([
        "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
      ]) as never,
    )
    const refSwapHex = toHexRef(
      refSwapAbi.encode("exactInputSingle" as never, [
        [wethAddr, usdcAddr, 500n, ALICE, 100_000_000_000_000_000n, 247_500_000n, 0n],
      ] as never) as Uint8Array,
    )
    expect(swapCalldata.toLowerCase()).toBe(refSwapHex.toLowerCase())

    const encodedMulticall = encodeCalldataAuto("multicall(uint256 deadline, bytes[] data)", [
      "1765000000",
      [encodedApprove.calldata, swapCalldata],
    ])
    const refMulticallAbi = VoltaireAbiRef.Abi(
      VoltaireAbiRef.parseHumanReadable(["function multicall(uint256 deadline, bytes[] data)"]) as never,
    )
    const refMulticallHex = toHexRef(
      refMulticallAbi.encode("multicall" as never, [
        1_765_000_000n,
        [encodedApprove.calldata, swapCalldata],
      ] as never) as Uint8Array,
    )
    expect(encodedMulticall.calldata.toLowerCase()).toBe(refMulticallHex.toLowerCase())
    const decodedMulticall = decodeCalldataAuto(encodedMulticall.calldata)
    expect(decodedMulticall.functionName).toBe("multicall")
    expect(decodedMulticall.params).toHaveLength(2)

    // 2. WhatsABI extraction + differential equivalence vs @tevm/voltaire/Bytecode.toAbi
    const usdcBytecode = SEEDED_CONTRACT_BYTECODES[usdcAddr]!
    const whatsAbi = extractWhatsAbi(usdcBytecode)
    expect(whatsAbi.source).toBe("voltaire-whatsabi")
    expect(whatsAbi.selectorCount).toBeGreaterThanOrEqual(4)
    expect(whatsAbi.selectors.some((s) => s.selector === "0x095ea7b3" && s.functionName === "approve")).toBe(true)
    expect(whatsAbi.hasSstore).toBe(true)
    expect(whatsAbi.hasSload).toBe(true)
    expect(whatsAbi.events.length).toBeGreaterThanOrEqual(1)
    const refToAbi = VoltaireBytecodeRef.toAbi(VoltaireBytecodeRef.fromHex(usdcBytecode)) as ReadonlyArray<{
      readonly type: string
      readonly selector?: string
      readonly hash?: string
    }>
    const refSelectors = refToAbi
      .filter((i) => i.type === "function")
      .map((i) => i.selector?.toLowerCase())
      .filter((x): x is string => Boolean(x))
      .sort()
    const gotSelectors = whatsAbi.selectors.map((s) => s.selector.toLowerCase()).sort()
    expect(gotSelectors).toEqual(refSelectors)
    const refEvents = refToAbi
      .filter((i) => i.type === "event")
      .map((i) => i.hash?.toLowerCase())
      .filter((x): x is string => Boolean(x))
      .sort()
    const gotEvents = whatsAbi.events.map((e) => e.topic0.toLowerCase()).sort()
    expect(gotEvents).toEqual(refEvents)

    // 3. Exact Keccak-256 Solidity mapping slot derivation
    const balSlot = deriveMappingSlot(ALICE, 9n)
    const allowSlot = deriveNestedMappingSlot(ALICE, routerAddr, 10n)
    expect(balSlot).toMatch(/^0x[0-9a-f]{64}$/)
    expect(allowSlot).toMatch(/^0x[0-9a-f]{64}$/)
    expect(balSlot).not.toBe(allowSlot)

    // 4. Full trace simulation (swap + risky unlimited approval + unverified token warning)
    const now = 1_765_000_000_000
    await Effect.runPromise(
      Effect.gen(function* () {
        const node = yield* StaxNode
        yield* node.deployBytecode(routerAddr, SEEDED_CONTRACT_BYTECODES[routerAddr]!)
        yield* node.deployBytecode(usdcAddr, usdcBytecode)
        const unverifiedAddr = "0x3f91a04c8b201e77d41c92a1e8f0043b9a2c0000"
        yield* node.deployBytecode(unverifiedAddr, SEEDED_CONTRACT_BYTECODES[unverifiedAddr]!)

        const swapTx = {
          from: ALICE,
          to: routerAddr,
          valueWei: 100_000_000_000_000_000n,
          data: swapCalldata,
          nonce: 0,
          chainId: 8453,
          gasLimit: 220_000n,
        }
        const swapReceipt = yield* node.simulateTransaction(swapTx, now)
        const swapTrace = buildFullSimulationTrace({
          tx: swapTx,
          receipt: swapReceipt,
          runNumber: 1,
          targetBytecode: SEEDED_CONTRACT_BYTECODES[routerAddr]!,
          senderEthBeforeWei: 5_000_000_000_000_000_000n,
          senderUsdcBeforeMicro: 500_000_000n,
          expectedOutUsdcMicro: 250_000_000n,
        })
        expect(swapTrace.succeeded).toBe(true)
        expect(swapTrace.tokenChanges.length).toBeGreaterThanOrEqual(2)
        expect(swapTrace.tokenChanges.some((t) => t.symbol === "USDC" && t.verified && t.tokenLists.length >= 2)).toBe(true)
        expect(swapTrace.storageDiffs.length).toBeGreaterThanOrEqual(3)
        expect(swapTrace.logs.some((l) => l.eventName === "Transfer" || l.eventName === "Swap")).toBe(true)
        expect(swapTrace.whatsAbi.selectorCount).toBeGreaterThanOrEqual(1)
        // Wave 3 authentic SwapRouter02 V3 callback order + real slot0 tick & sqrtPriceX96 + 7-arg Swap log
        expect(swapTrace.callTrace.map((f) => f.functionName)).toEqual([
          "exactInputSingle",
          "swap",
          "transfer",
          "uniswapV3SwapCallback",
          "deposit",
          "transfer",
        ])
        expect(swapTrace.callTrace.find((f) => f.id === "call-2")?.argsPreview).toContain("Your wallet")
        expect(swapTrace.callTrace.find((f) => f.id === "call-4")?.sstoreCount).toBe(1)
        expect(swapTrace.callTrace.find((f) => f.id === "call-5")?.sstoreCount).toBe(2)
        expect(swapTrace.logs.map((l) => l.eventName)).toEqual(["Transfer", "Deposit", "Transfer", "Swap"])
        expect(swapTrace.logs[3]!.args).toHaveLength(7)
        // Virtual liquidity = isqrt(100e18 * 285000e6) = 5338539126015655
        expect(swapTrace.logs[3]!.args.find((a) => a.name === "liquidity")?.value).toBe("5338539126015655")
        const slot0Diff = swapTrace.storageDiffs.find((d) => d.slotLabel.startsWith("slot0"))
        expect(slot0Diff?.decodedBefore).toMatch(/^price /)
        expect(slot0Diff?.before).not.toBe(slot0Diff?.after)
        expect(slot0Diff?.slotDerivation).toContain("int24 tick")
        expect(swapTrace.storageDiffs.every((d) => Boolean(d.slotDerivation))).toBe(true)

        // Risky unlimited ERC-20 approval on unverified token -> flags both unlimited approval + unverified token
        const unlimitedApprove = encodeCalldataAuto("approve(address spender, uint256 amount)", [
          "0x9999999999999999999999999999999999999999",
          "115792089237316195423570985008687907853269984665640564039457584007913129639935",
        ])
        const riskyTx = {
          from: ALICE,
          to: unverifiedAddr,
          valueWei: 0n,
          data: unlimitedApprove.calldata,
          nonce: 1,
          chainId: 8453,
          gasLimit: 120_000n,
        }
        const riskyReceipt = yield* node.simulateTransaction(riskyTx, now + 1)
        const riskyTrace = buildFullSimulationTrace({
          tx: riskyTx,
          receipt: riskyReceipt,
          runNumber: 2,
          targetBytecode: SEEDED_CONTRACT_BYTECODES[unverifiedAddr]!,
          senderEthBeforeWei: 5_000_000_000_000_000_000n,
        })
        expect(riskyTrace.toVerified).toBe(false)
        expect(riskyTrace.warnings.some((w) => /unlimited/i.test(w))).toBe(true)
        expect(riskyTrace.warnings.some((w) => /unverified|not on/i.test(w))).toBe(true)
        expect(riskyTrace.storageDiffs.some((d) => /allowance/i.test(d.slotLabel))).toBe(true)
        expect(riskyTrace.storageDiffs[0]!.decodedAfter).toMatch(/^unlimited /)
        expect(riskyTrace.storageDiffs[0]!.slotDerivation).toContain("keccak256(")
      }).pipe(
        Effect.provide(
          StaxNodeLayer({
            mode: "trusted_fork",
            chainId: 8453,
            initialAccounts: { [ALICE]: { balanceWei: 5_000_000_000_000_000_000n } },
          }),
        ),
      ),
    )
  })
})

describe("@stax/node ABI decoder work bounds (regression)", () => {
  const bigintSafe = (_key: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v)

  it("refuses aliased nested-array calldata instead of expanding it to millions of values", () => {
    // Every word is 256. Each nested array then claims length 256 and points every element at
    // the same bytes. 9,476 bytes used to decode into 16.7 million values in about 20 seconds.
    const selector = computeSelector("f(uint256[][][])")
    const word = "0".repeat(61) + "100"
    const calldata = `${selector}${word.repeat(296)}` as `0x${string}`
    expect((calldata.length - 2) / 2).toBe(9_476)

    const started = performance.now()
    const decoded = decodeCalldataAuto(calldata, { signature: "f(uint256[][][] a)" })
    const elapsedMs = performance.now() - started

    expect(elapsedMs).toBeLessThan(2_000)
    expect(JSON.stringify(decoded, bigintSafe).length).toBeLessThan(200_000)
  })

  it("still decodes honest nested arrays", () => {
    const encoded = encodeCalldataAuto("f(uint256[][] a)", [
      [
        [1n, 2n, 3n],
        [4n, 5n],
        [],
      ],
    ])
    const decoded = decodeCalldataAuto(encoded.calldata, { signature: "f(uint256[][] a)" })
    expect(decoded.functionName).toBe("f")
    expect(JSON.stringify(decoded.params, bigintSafe)).toContain("1")
  })

  it("rejects out-of-range integer widths before any big shift", () => {
    const started = performance.now()
    expect(() => encodeCalldataAuto("f(uint1000000000 a)", [1n])).toThrow()
    expect(() => encodeCalldataAuto("f(int7 a)", [1n])).toThrow()
    expect(() => encodeCalldataAuto("f(uint264 a)", [1n])).toThrow()
    expect(performance.now() - started).toBeLessThan(1_000)
    // Valid widths keep working.
    expect(encodeCalldataAuto("f(uint8 a)", [255n]).calldata.endsWith("ff")).toBe(true)
    expect(() => encodeCalldataAuto("f(uint8 a)", [256n])).toThrow()
  })

  it("rejects an oversized fixed array length from the signature before allocating", () => {
    const selector = computeSelector("f(uint256[4000000000])")
    const started = performance.now()
    const decoded = decodeCalldataAuto(`${selector}${"0".repeat(64)}` as `0x${string}`, {
      signature: "f(uint256[4000000000] a)",
    })
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(JSON.stringify(decoded, bigintSafe).length).toBeLessThan(10_000)
  })
})
