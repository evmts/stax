import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import * as VoltaireAbiRef from "@tevm/voltaire/Abi"
import * as VoltaireBytecodeRef from "@tevm/voltaire/Bytecode"
import {
  DEV_CONTRACT_BYTECODE,
  TevmBaseCommonLayer,
  computeSelector,
  decodeCalldataAuto,
  deriveMappingSlot,
  deriveNestedMappingSlot,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  extractWhatsAbi,
  makeNodeReadRouter,
  routeNodeRead,
  type NodeReadRequest,
} from "./index.ts"

const ALICE = "0x1111111111111111111111111111111111111111"

describe("@stax/node unified Tevm + Voltaire node layer", () => {
  it("exports canonical @tevm/effect BaseCommon layer", () => {
    expect(TevmBaseCommonLayer).toBeDefined()
  })

  it("makeNodeReadRouter routes with the pure router and validates its configuration", async () => {
    const router = makeNodeReadRouter({ mode: "trusted_fork", chainId: 8453 })
    expect(router.chainId).toBe(8453)
    expect(router.mode).toBe("trusted_fork")
    expect(await Effect.runPromise(router.epoch())).toBe(0)
    expect(await Effect.runPromise(router.route({ kind: "mutable_account", address: ALICE }))).toBe("fork_engine")
    expect(await Effect.runPromise(router.route({ kind: "address_history", address: ALICE }))).toBe("minimal_indexer")
    expect(
      await Effect.runPromise(router.route({ kind: "block_by_number", blockNumber: 25_000_000n })),
    ).toBe("upstream_rpc")
    expect(
      await Effect.runPromise(router.route({ kind: "block_by_number", blockNumber: 25_000_001n })),
    ).toBe("fork_engine")
    expect(() => makeNodeReadRouter({ mode: "trusted_local", chainId: 0 })).toThrow("Invalid chainId")
    expect(() => makeNodeReadRouter({ mode: "trusted_local", forkBlockNumber: -1n })).toThrow("Invalid forkBlockNumber")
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


  it("auto-encodes/decodes ABI via Voltaire, extracts WhatsABI from real compiled bytecode, and derives Solidity mapping slots", () => {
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
    expect(decodeCalldataAuto(refMulticallHex).params[1]!.value).toBe(
      JSON.stringify([encodedApprove.calldata, swapCalldata]),
    )

    // 2. WhatsABI extraction + differential equivalence vs @tevm/voltaire/Bytecode.toAbi
    const usdcBytecode = DEV_CONTRACT_BYTECODE.DevUSDC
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
  })
})

describe("@stax/node multi-dimensional tuple arrays (regression)", () => {
  // Only the last array suffix of a tuple used to survive parsing, so `(…)[2][]` got the
  // selector and layout of `(…)[]`, which belongs to a different function.
  const pair = (n: bigint) => [n, `item ${n}`]
  const cases: ReadonlyArray<{ readonly suffix: string; readonly value: ReadonlyArray<unknown> }> = [
    { suffix: "[]", value: [pair(1n), pair(2n)] },
    { suffix: "[2]", value: [pair(1n), pair(2n)] },
    { suffix: "[2][]", value: [[pair(1n), pair(2n)], [pair(3n), pair(4n)]] },
    { suffix: "[2][]", value: [] },
    { suffix: "[][2]", value: [[pair(1n)], []] },
    { suffix: "[][]", value: [[pair(1n), pair(2n)], [], [pair(3n)]] },
    { suffix: "[1][][2]", value: [[[pair(1n)], [pair(2n)]], []] },
  ]

  for (const { suffix, value } of cases) {
    it(`matches Voltaire for (uint256,string)${suffix} with ${value.length} elements`, () => {
      const signature = `function f((uint256 id, string label)${suffix} calldata items)`
      const encoded = encodeCalldataAuto(signature, [value])
      const reference = VoltaireAbiRef.encodeParameters(
        [
          {
            type: `tuple${suffix}`,
            name: "items",
            components: [
              { type: "uint256", name: "id" },
              { type: "string", name: "label" },
            ],
          },
        ] as never,
        [value] as never,
      )
      expect(encoded.selector).toBe(computeSelector(`f((uint256,string)${suffix})`))
      expect(encoded.calldata).toBe(`${encoded.selector}${Buffer.from(reference).toString("hex")}`)

      const decoded = decodeCalldataAuto(encoded.calldata, { signature })
      expect(decoded.abiSource).toBe("user-signature")
      expect(decoded.params.map(({ name, type, value }) => ({ name, type, value }))).toEqual([
        {
          name: "items",
          type: `tuple${suffix}`,
          value: JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)),
        },
      ])
    })
  }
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

describe("@stax/node ABI inspector correctness (regression)", () => {
  const word = (n: bigint) => n.toString(16).padStart(64, "0")
  const BOB = "0x2222222222222222222222222222222222222222"
  const WETH = "0x4200000000000000000000000000000000000006"
  const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
  const UNLISTED = "0xdead00000000000000000000000000000000babe"

  it("keeps every dimension of a tuple array in the selector and the encoding", () => {
    const signature = "f((uint256 a)[2][1] x)"
    const { calldata } = encodeCalldataAuto(signature, [[[[1], [2]]]])
    expect(calldata).toBe(`${computeSelector("f((uint256)[2][1])")}${word(1n)}${word(2n)}`)
    expect(decodeCalldataAuto(calldata, { signature }).params).toEqual([
      { name: "x", type: "tuple[2][1]", value: '[[["1"],["2"]]]' },
    ])
  })

  it("labels an amount only with the token its calldata names", () => {
    const transfer = encodeCalldataAuto("transfer(address to, uint256 amount)", [BOB, 10n ** 18n])
    const amount = decodeCalldataAuto(transfer.calldata).params[1]!
    expect(amount.value).toBe("1000000000000000000")
    expect(amount.display).toBeUndefined()
    const nft = encodeCalldataAuto("safeTransferFrom(address,address,uint256)", [ALICE, BOB, 10n ** 18n])
    expect(decodeCalldataAuto(nft.calldata).params[2]!.display).toBeUndefined()

    const swapDisplays = (tokenIn: string, tokenOut: string, amountIn: bigint, amountOutMinimum: bigint, chainId = 8453) => {
      const { params } = decodeCalldataAuto(
        encodeUniswapV3ExactInputSingle({ tokenIn, tokenOut, fee: 500, recipient: ALICE, amountIn, amountOutMinimum }),
        { chainId },
      )
      const display = (name: string) => params.find((p) => p.name === `params.${name}`)!.display
      return { amountIn: display("amountIn"), amountOut: display("amountOutMinimum") }
    }
    const wethToUsdc = swapDisplays(WETH, USDC, 10n ** 17n, 247_500_000n)
    expect(wethToUsdc.amountIn).toMatch(/ WETH$/)
    expect(wethToUsdc.amountOut).toMatch(/ USDC$/)
    expect(swapDisplays(WETH, USDC, 10n ** 17n, 247_500_000n, 1)).toEqual({
      amountIn: undefined,
      amountOut: undefined,
    })
    const usdcToWeth = swapDisplays(USDC, WETH, 247_500_000n, 10n ** 17n)
    expect(usdcToWeth.amountIn).toMatch(/ USDC$/)
    expect(usdcToWeth.amountOut).toMatch(/ WETH$/)
    expect(swapDisplays(UNLISTED, UNLISTED, 10n ** 18n, 247_500_000n)).toEqual({
      amountIn: undefined,
      amountOut: undefined,
    })
  })

  it("rejects arguments that do not fit the signature instead of encoding a different value", () => {
    const rejected: ReadonlyArray<readonly [string, ReadonlyArray<unknown>]> = [
      ["f(bool a)", []],
      ["f(bool a)", [2]],
      ["f(string a)", []],
      ["f(string a)", [undefined]],
      ["f(uint256 a)", [1.9]],
      ["f(uint256 a)", ["  "]],
      ["f(uint256 a)", [Number.MAX_SAFE_INTEGER + 1]],
      ["f(uint256 a)", [[1]]],
      ["f(uint256 a)", [1, 2]],
      ["f(uint256[] a)", [5]],
      ["f((uint256 a, bool b) x)", [[1]]],
      ["f((uint256 a, bool b) x)", [[1, true, 3]]],
      ["f((uint256 a, bool b) x)", [{ a: 1 }]],
    ]
    for (const [signature, args] of rejected) {
      expect(() => encodeCalldataAuto(signature, args)).toThrow()
    }
    for (const [arg, encoded] of [[1, 1n], [true, 1n], ["true", 1n], [0, 0n], ["false", 0n]] as const) {
      expect(encodeCalldataAuto("f(bool a)", [arg]).calldata.slice(10)).toBe(word(encoded))
    }
  })

  it("renders bytes inside arrays as hex", () => {
    // Independently laid out multicall(1, [0x095ea7b3, 0x04e45aaf00]).
    // Offsets are relative to the first element head after the length word.
    const calldata = "0x5ae401dc" + word(1n) + word(64n) + word(2n) + word(64n) + word(128n) +
      word(4n) + "095ea7b3".padEnd(64, "0") + word(5n) + "04e45aaf00".padEnd(64, "0")
    const data = decodeCalldataAuto(calldata).params[1]!.value
    expect(data).toBe('["0x095ea7b3","0x04e45aaf00"]')
    expect(encodeCalldataAuto("multicall(uint256,bytes[])", [1n, data]).calldata).toBe(calldata)
    const signature = "batch((bytes2 code, uint256 n)[] rows)"
    const nested = encodeCalldataAuto(signature, [[["0xabcd", 42n]]])
    expect(decodeCalldataAuto(nested.calldata, { signature }).params[0]!.value).toBe('[["0xabcd","42"]]')
  })

  it("reports every DevWETH9 function and event, and payability per function", () => {
    const weth = extractWhatsAbi(DEV_CONTRACT_BYTECODE.DevWETH9)
    expect(weth.selectorCount).toBe(11)
    expect(weth.selectors.some((s) => s.selector === "0xdd62ed3e")).toBe(true)
    expect(weth.events.map((e) => e.eventName).sort()).toEqual(["Approval", "Deposit", "Transfer", "Withdrawal"])
    expect(weth.selectors.filter((s) => s.payable).map((s) => s.functionName)).toEqual(["deposit"])

    const usdc = extractWhatsAbi(DEV_CONTRACT_BYTECODE.DevUSDC)
    expect(usdc.selectors.filter((s) => s.payable)).toEqual([])
    expect(usdc.selectors.every((s) => s.stateMutability === "nonpayable")).toBe(true)
    // Solidity's older global CALLVALUE guard uses a zero pushed by PUSH1.
    const guarded = extractWhatsAbi("0x348015600a57600080fd5b5063095ea7b314")
    expect(guarded.selectors[0]!.payable).toBe(false)
    // The comparison has no jump, so the function body cannot be located.
    expect(extractWhatsAbi("0x63095ea7b314").selectors[0]!.stateMutability).toBe("unknown")
  })

  it("gives every source file an owner in PACKAGE.ts", () => {
    const manifest = readFileSync(path.join(import.meta.dir, "../PACKAGE.ts"), "utf8")
    const unowned = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !manifest.includes(`"src/${f}"`))
    expect(unowned).toEqual([])
  })
})

it("preserves the maximum uint256 allowance in approve calldata", () => {
  const maxAllowance = ((1n << 256n) - 1n).toString()
  const encoded = encodeCalldataAuto("approve(address spender, uint256 amount)", [ALICE, maxAllowance])

  expect(encoded.calldata).toBe(`0x095ea7b3${ALICE.slice(2).padStart(64, "0")}${"ff".repeat(32)}`)
})
