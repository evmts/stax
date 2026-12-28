import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Effect, Exit, Layer } from "effect"
import { NodeReadError, type Bytes32, type EthAddress, type HexString } from "@stax/core"
import {
  BASE_ETH_USDC_POOL,
  BASE_SWAP_ROUTER02,
  BASE_USDC_ADDRESS,
  BASE_WETH_ADDRESS,
  WalletService,
  WalletServiceMemory,
  createSimulationAttestation,
  normalizeTransactionEnvelope,
  type SigningScope,
  type SimulationReceipt,
  type TransactionRequest,
} from "@stax/services"
import {
  DEV_ALWAYS_REVERT,
  DEV_CHAIN_STORAGE_LAYOUTS,
  DEV_CONTRACT_BYTECODE,
  DEV_COUNTER,
  DEV_COUNTER_PROXY,
  EpochStateCache,
  MemoryState,
  OverlayState,
  StaxNode,
  StaxNodeLayer,
  buildFullSimulationTrace,
  computeSelector,
  deriveMappingSlot,
  devChainGenesis,
  encodeCalldataAuto,
  encodeUniswapV3ExactInputSingle,
  formatImmutableCacheKey,
  memoryBaseState,
  padUint256Hex,
  type StaxNodeConfig,
  type StaxNodeShape,
  type UpstreamRpc,
} from "./index.ts"
import { ExecutionEngineLocal } from "./execution-engine-local.ts"

const ALICE: EthAddress = "0x1111111111111111111111111111111111111111"
const BOB: EthAddress = "0x2222222222222222222222222222222222222222"
const ONE_ETH = 10n ** 18n
const NOW = 1_765_000_000_000
const SECRET = "execution-test-attestation-secret"
const INCREMENT = computeSelector("increment()")

const LOCAL_CONFIG: StaxNodeConfig = {
  mode: "trusted_local",
  chainId: 8453,
  attestationSecret: SECRET,
  initialAccounts: devChainGenesis({
    accounts: { [ALICE]: ONE_ETH, [BOB]: ONE_ETH },
    usdcBalances: { [ALICE]: 250_000_000n },
  }),
}

function runNode<A, E>(
  config: StaxNodeConfig,
  effect: Effect.Effect<A, E, StaxNode | WalletService>,
  scope: SigningScope = "canonical",
): Promise<A> {
  const layer = Layer.mergeAll(
    StaxNodeLayer(config).pipe(Layer.provide(ExecutionEngineLocal)),
    WalletServiceMemory(ALICE, SECRET, scope),
  )
  return Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, E>)
}

function tx(fields: Partial<TransactionRequest> & Pick<TransactionRequest, "to" | "data">): TransactionRequest {
  return {
    chainId: 8453,
    from: ALICE,
    valueWei: 0n,
    nonce: 0,
    gasLimit: 300_000n,
    expiresAt: NOW + 30_000,
    ...fields,
  }
}

function quoteUsdcOut(wethIn: bigint, reserveWeth: bigint, reserveUsdc: bigint): bigint {
  const inWithFee = wethIn * 9995n
  return (inWithFee * reserveUsdc) / (reserveWeth * 10000n + inWithFee)
}

function swapTx(amountIn: bigint, minOut: bigint, fields?: Partial<TransactionRequest>): TransactionRequest {
  return tx({
    to: BASE_SWAP_ROUTER02,
    valueWei: amountIn,
    data: encodeUniswapV3ExactInputSingle({
      tokenIn: BASE_WETH_ADDRESS,
      tokenOut: BASE_USDC_ADDRESS,
      fee: 500,
      recipient: ALICE,
      amountIn,
      amountOutMinimum: minOut,
      sqrtPriceLimitX96: 0n,
    }),
    ...fields,
  })
}

/** In-memory upstream JSON-RPC serving one block. Records every request it answers. */
function fakeUpstream(options: {
  readonly chainId: number
  readonly blockNumber: bigint
  readonly blockHash: Bytes32
  readonly accounts: Readonly<
    Record<string, { balance: bigint; nonce: bigint; code: HexString; storage?: Record<string, bigint> }>
  >
}): { readonly rpc: UpstreamRpc; readonly requests: Array<{ method: string; params: ReadonlyArray<unknown> }> } {
  const requests: Array<{ method: string; params: ReadonlyArray<unknown> }> = []
  const hex = (n: bigint) => `0x${n.toString(16)}`
  const rpc: UpstreamRpc = {
    request: (method, params) =>
      Effect.gen(function* () {
        requests.push({ method, params })
        if (method === "eth_chainId") return hex(BigInt(options.chainId))
        if (method === "eth_getBlockByNumber") {
          if (params[0] !== hex(options.blockNumber)) return null
          return {
            number: hex(options.blockNumber),
            hash: options.blockHash,
            parentHash: `0x${"ab".repeat(32)}`,
            stateRoot: `0x${"cd".repeat(32)}`,
            timestamp: hex(1_764_000_000n),
            gasLimit: hex(120_000_000n),
            baseFeePerGas: hex(4_000_000n),
            miner: "0x4200000000000000000000000000000000000011",
            mixHash: `0x${"ef".repeat(32)}`,
          }
        }
        const selector = params[params.length - 1] as { blockHash?: string; requireCanonical?: boolean }
        if (selector?.blockHash !== options.blockHash || selector.requireCanonical !== true) {
          return yield* Effect.fail(
            new NodeReadError({ method, reason: `state read not pinned to ${options.blockHash}` }),
          )
        }
        const account = options.accounts[String(params[0]).toLowerCase()]
        if (method === "eth_getBalance") return hex(account?.balance ?? 0n)
        if (method === "eth_getTransactionCount") return hex(account?.nonce ?? 0n)
        if (method === "eth_getCode") return account?.code ?? "0x"
        if (method === "eth_getStorageAt") {
          return padUint256Hex(account?.storage?.[String(params[1])] ?? 0n)
        }
        return yield* Effect.fail(new NodeReadError({ method, reason: "unsupported upstream method" }))
      }),
  }
  return { rpc, requests }
}

const FORK_HASH: Bytes32 = `0x${"7a".repeat(32)}`
function forkConfig(overrides?: { readonly counterValue?: bigint }) {
  const upstream = fakeUpstream({
    chainId: 8453,
    blockNumber: 31_000_000n,
    blockHash: FORK_HASH,
    accounts: {
      [ALICE]: { balance: 5n * ONE_ETH, nonce: 7n, code: "0x" },
      [DEV_COUNTER]: {
        balance: 0n,
        nonce: 1n,
        code: DEV_CONTRACT_BYTECODE.DevCounter,
        storage: { "0x0": overrides?.counterValue ?? 41n },
      },
    },
  })
  const config: StaxNodeConfig = {
    mode: "trusted_fork",
    chainId: 8453,
    forkBlockNumber: 31_000_000n,
    attestationSecret: SECRET,
    upstream: upstream.rpc,
  }
  return { config, requests: upstream.requests }
}

describe("@stax/node real EVM execution", () => {
  it("identical calldata against different storage produces different results and different gas", async () => {
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const call = tx({ to: DEV_COUNTER, data: INCREMENT })
        const fresh = yield* node.simulate(call, { nowMs: NOW })
        yield* node.setStorageAt(DEV_COUNTER, padUint256Hex(0n), padUint256Hex(7n))
        const warm = yield* node.simulate(call, { nowMs: NOW })
        return { fresh, warm }
      }),
    )
    expect(result.fresh.receipt.succeeded).toBe(true)
    expect(result.warm.receipt.succeeded).toBe(true)
    // Same calldata. The EVM read a different slot value, so the return data differs.
    expect(BigInt(result.fresh.execution.output)).toBe(1n)
    expect(BigInt(result.warm.execution.output)).toBe(8n)
    // SSTORE 0 -> 1 costs 20,000 gas more than 7 -> 8 minus the cold access both pay.
    expect(result.fresh.receipt.gasUsed - result.warm.receipt.gasUsed).toBe(17_100n)
    expect(result.fresh.execution.storageChanges).toEqual([
      { address: DEV_COUNTER, slot: 0n, before: 0n, after: 1n, frameIndex: 0 },
    ])
    expect(result.warm.execution.storageChanges).toEqual([
      { address: DEV_COUNTER, slot: 0n, before: 7n, after: 8n, frameIndex: 0 },
    ])
    expect(result.fresh.execution.engine.name).toBe("zevm-call-wasm")
  })

  it("a real REVERT with Error(string) yields the decoded reason and a failed receipt", async () => {
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const always = yield* node.simulate(tx({ to: DEV_ALWAYS_REVERT, data: "0x" }), { nowMs: NOW })
        const tooMuch = tx({
          to: BASE_USDC_ADDRESS,
          data: encodeCalldataAuto("transfer(address to, uint256 amount)", [BOB, "250000001"]).calldata,
        })
        const overdraw = yield* node.simulate(tooMuch, { nowMs: NOW })
        const justEnough = yield* node.simulate(
          tx({
            to: BASE_USDC_ADDRESS,
            data: encodeCalldataAuto("transfer(address to, uint256 amount)", [BOB, "250000000"]).calldata,
          }),
          { nowMs: NOW },
        )
        const bytecode = (yield* node.getBytecode(BASE_USDC_ADDRESS)).bytecode
        const trace = buildFullSimulationTrace({ tx: tooMuch, outcome: overdraw, runNumber: 1, targetBytecode: bytecode })
        return { always, overdraw, justEnough, trace }
      }),
    )
    expect(result.always.receipt.succeeded).toBe(false)
    expect(result.always.execution.status).toBe("revert")
    expect(result.always.execution.revertReason).toBe("Stax: always reverts")
    expect(result.always.failure).toBe("execution reverted: Stax: always reverts")
    expect(result.always.receipt.assetDeltas).toEqual([])
    expect(result.always.execution.storageChanges).toEqual([])

    // One unit over the balance reverts inside the token. One unit less succeeds.
    expect(result.overdraw.receipt.succeeded).toBe(false)
    expect(result.overdraw.execution.revertReason).toBe("ERC20: transfer amount exceeds balance")
    expect(result.overdraw.execution.logs).toEqual([])
    expect(result.justEnough.receipt.succeeded).toBe(true)
    expect(result.trace.succeeded).toBe(false)
    expect(result.trace.revertReason).toBe("Execution reverted: ERC20: transfer amount exceeds balance")
    expect(result.trace.callTrace[0]!.succeeded).toBe(false)
    expect(result.trace.callTrace[0]!.revertReason).toBe("ERC20: transfer amount exceeds balance")
  })

  it("a real out-of-gas halt consumes the whole limit and reports the halt reason", async () => {
    const outcome = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.simulate(tx({ to: DEV_COUNTER, data: INCREMENT, gasLimit: 30_000n }), { nowMs: NOW })
      }),
    )
    expect(outcome.receipt.succeeded).toBe(false)
    expect(outcome.execution.status).toBe("halt")
    expect(outcome.execution.haltReason).toBe("outOfGas")
    expect(outcome.receipt.gasUsed).toBe(30_000n)
    expect(outcome.failure).toBe("execution halted: outOfGas")
  })

  it("a swap runs nested CALL and STATICCALL frames with real storage diffs and decoded logs", async () => {
    const amountIn = ONE_ETH / 10n
    const expectedOut = quoteUsdcOut(amountIn, 50n * ONE_ETH, 142_500_000_000n)
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const call = swapTx(amountIn, expectedOut)
        const outcome = yield* node.simulate(call, { nowMs: NOW })
        const tooGreedy = yield* node.simulate(swapTx(amountIn, expectedOut + 1n), { nowMs: NOW })
        const trace = buildFullSimulationTrace({
          tx: call,
          outcome,
          runNumber: 1,
          targetBytecode: (yield* node.getBytecode(BASE_SWAP_ROUTER02)).bytecode,
          storageLayouts: DEV_CHAIN_STORAGE_LAYOUTS,
        })
        return { outcome, tooGreedy, trace }
      }),
    )
    const { execution, receipt } = result.outcome
    expect(receipt.succeeded).toBe(true)
    // The router returns the pool's real output, which equals the constant-product formula.
    expect(BigInt(execution.output)).toBe(expectedOut)
    // Asking for one micro USDC more makes the pool itself revert.
    expect(result.tooGreedy.execution.revertReason).toBe("Too little received")

    const frames = execution.frames.map((f) => `${f.depth}:${f.type}:${f.to}:${f.input.slice(0, 10)}`)
    expect(frames).toEqual([
      `0:CALL:${BASE_SWAP_ROUTER02}:0x04e45aaf`,
      `1:CALL:${BASE_WETH_ADDRESS}:${computeSelector("deposit()")}`,
      `1:CALL:${BASE_WETH_ADDRESS}:${computeSelector("transfer(address,uint256)")}`,
      `1:CALL:${BASE_ETH_USDC_POOL}:${computeSelector("swap(address,uint256)")}`,
      `2:STATICCALL:${BASE_WETH_ADDRESS}:${computeSelector("balanceOf(address)")}`,
      `2:CALL:${BASE_USDC_ADDRESS}:${computeSelector("transfer(address,uint256)")}`,
    ])
    expect(execution.frames[1]!.value).toBe(amountIn)
    expect(execution.frames.every((f) => f.error === undefined)).toBe(true)
    const childGas = execution.frames.filter((f) => f.depth === 1).reduce((sum, f) => sum + f.gasUsed, 0n)
    expect(childGas).toBeLessThan(execution.gasUsed)

    const diff = (address: EthAddress, slot: Bytes32) =>
      execution.storageChanges.find((c) => c.address === address && padUint256Hex(c.slot) === slot)
    const poolWeth = diff(BASE_WETH_ADDRESS, deriveMappingSlot(BASE_ETH_USDC_POOL, 0n))!
    expect(poolWeth.after - poolWeth.before).toBe(amountIn)
    const aliceUsdc = diff(BASE_USDC_ADDRESS, deriveMappingSlot(ALICE, 0n))!
    expect(aliceUsdc.before).toBe(250_000_000n)
    expect(aliceUsdc.after).toBe(250_000_000n + expectedOut)
    expect(diff(BASE_ETH_USDC_POOL, padUint256Hex(0n))!.after).toBe(50n * ONE_ETH + amountIn)
    expect(diff(BASE_ETH_USDC_POOL, padUint256Hex(1n))!.after).toBe(142_500_000_000n - expectedOut)
    // The pool wrote its own reserves. The token wrote the balance, inside the nested frame.
    expect(execution.frames[diff(BASE_ETH_USDC_POOL, padUint256Hex(0n))!.frameIndex]!.to).toBe(BASE_ETH_USDC_POOL)
    expect(execution.frames[aliceUsdc.frameIndex]!.to).toBe(BASE_USDC_ADDRESS)
    expect(execution.frames[aliceUsdc.frameIndex]!.depth).toBe(2)

    expect(result.trace.logs.map((l) => `${l.contractName}.${l.eventName}`)).toEqual([
      "WETH9.Deposit",
      "WETH9.Transfer",
      "USDC.Transfer",
      "Pool.Swap",
    ])
    const usdcTransfer = result.trace.logs[2]!
    expect(usdcTransfer.args.map((a) => a.value)).toEqual([BASE_ETH_USDC_POOL, ALICE, expectedOut.toString()])
    const swapLog = result.trace.logs[3]!
    expect(swapLog.args.find((a) => a.name === "amount1")!.value).toBe((-expectedOut).toString())
    expect(swapLog.frameId).toBe("call-3")

    const aliceChanges = result.trace.tokenChanges.filter((c) => c.account === ALICE)
    expect(aliceChanges.map((c) => `${c.symbol}:${c.deltaRaw}`).sort()).toEqual(
      [`ETH:${(-amountIn).toString()}`, `USDC:${expectedOut.toString()}`].sort(),
    )
    expect(aliceChanges.find((c) => c.symbol === "USDC")!.beforeRaw).toBe("250000000")
    expect(result.trace.storageDiffs.find((s) => s.slotLabel.startsWith("reserveUsdc"))!.decodedAfter).toContain("USDC")
    expect(result.trace.callTrace).toHaveLength(6)
    expect(result.trace.callTrace[4]!.callType).toBe("STATICCALL")
    expect(result.trace.callTrace[0]!.gasUsed).toBe(Number(receipt.gasUsed))
    expect(receipt.assetDeltas[0]).toEqual({ asset: `ETH:${ALICE}`, deltaWei: -amountIn })
  })

  it("DELEGATECALL writes the proxy's storage and emits from the proxy's address", async () => {
    const outcome = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.simulate(tx({ to: DEV_COUNTER_PROXY, data: INCREMENT }), { nowMs: NOW })
      }),
    )
    const { execution } = outcome
    expect(outcome.receipt.succeeded).toBe(true)
    expect(execution.frames.map((f) => `${f.depth}:${f.type}:${f.to}`)).toEqual([
      `0:CALL:${DEV_COUNTER_PROXY}`,
      `1:DELEGATECALL:${DEV_COUNTER}`,
    ])
    // The implementation's code ran, but the write landed in the proxy and nowhere else.
    expect(execution.storageChanges).toEqual([
      { address: DEV_COUNTER_PROXY, slot: 0n, before: 0n, after: 1n, frameIndex: 1 },
    ])
    expect(execution.logs).toHaveLength(1)
    expect(execution.logs[0]!.address).toBe(DEV_COUNTER_PROXY)
    expect(execution.logs[0]!.frameIndex).toBe(1)
    expect(BigInt(execution.output)).toBe(1n)
  })

  it("executeTransaction commits state, charges gas, advances the nonce, and mines a new block", async () => {
    const amountIn = ONE_ETH / 4n
    const expectedOut = quoteUsdcOut(amountIn, 50n * ONE_ETH, 142_500_000_000n)
    const balanceOf = (holder: EthAddress) =>
      encodeCalldataAuto("balanceOf(address account)", [holder]).calldata
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const genesisHead = yield* node.head()
        const committed = yield* node.executeTransaction(swapTx(amountIn, expectedOut), NOW)
        const head = yield* node.head()
        const alice = yield* node.getAccount(ALICE)
        const usdc = yield* node.call({ to: BASE_USDC_ADDRESS, data: balanceOf(ALICE) })
        const reserveWeth = yield* node.getStorageAt(BASE_ETH_USDC_POOL, padUint256Hex(0n))
        const replay = yield* Effect.exit(node.executeTransaction(swapTx(amountIn, 0n), NOW))
        const second = yield* node.simulate(swapTx(amountIn, 0n, { nonce: 1 }), { nowMs: NOW })
        yield* node.resetFork()
        const afterReset = yield* node.getAccount(ALICE)
        const resetHead = yield* node.head()
        return { genesisHead, committed, head, alice, usdc, reserveWeth, replay, second, afterReset, resetHead }
      }),
    )
    const { committed } = result
    expect(committed.gasPriceWei).toBe(100_000_000n)
    expect(committed.feeWei).toBe(committed.execution.gasUsed * 100_000_000n)
    expect(result.alice.balanceWei).toBe(ONE_ETH - amountIn - committed.feeWei)
    expect(result.alice.nonce).toBe(1)
    expect(BigInt(result.usdc.output)).toBe(250_000_000n + expectedOut)
    expect(BigInt(result.reserveWeth)).toBe(50n * ONE_ETH + amountIn)
    // A new block: next number, parent link to the old head, and a different state root.
    expect(result.head.number).toBe(result.genesisHead.number + 1n)
    expect(result.head.parentHash).toBe(result.genesisHead.hash)
    expect(result.head.stateRoot).not.toBe(result.genesisHead.stateRoot)
    expect(result.head.hash).not.toBe(result.genesisHead.hash)
    // Replaying nonce 0 is refused. The next swap executes against the moved reserves.
    expect(Exit.isFailure(result.replay)).toBe(true)
    expect(BigInt(result.second.execution.output)).toBe(
      quoteUsdcOut(amountIn, 50n * ONE_ETH + amountIn, 142_500_000_000n - expectedOut),
    )
    expect(BigInt(result.second.execution.output)).toBeLessThan(expectedOut)
    expect(result.afterReset.balanceWei).toBe(ONE_ETH)
    expect(result.afterReset.nonce).toBe(0)
    expect(result.resetHead.stateRoot).toBe(result.genesisHead.stateRoot)
  })

  it("refuses transactions the chain would never include", async () => {
    const reasons = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const head = yield* node.head()
        const reason = (t: TransactionRequest) =>
          node.simulate(t, { nowMs: NOW }).pipe(
            Effect.match({ onFailure: (e) => e.reason, onSuccess: () => "simulated" }),
          )
        const base = { to: DEV_COUNTER, data: INCREMENT }
        return {
          wrongChain: yield* reason(tx({ ...base, chainId: 1 })),
          wrongNonce: yield* reason(tx({ ...base, nonce: 3 })),
          expired: yield* reason(tx({ ...base, expiresAt: NOW - 1 })),
          staleBlock: yield* reason(tx({ ...base, simulationBlockHash: `0x${"99".repeat(32)}` })),
          belowIntrinsic: yield* reason(tx({ ...base, gasLimit: 20_999n })),
          pinnedToHead: yield* reason(tx({ ...base, simulationBlockHash: head.hash })),
          badData: yield* reason(tx({ to: DEV_COUNTER, data: "0xzz" })),
        }
      }),
    )
    expect(reasons.wrongChain).toContain("chain 1")
    expect(reasons.wrongNonce).toContain("Nonce mismatch")
    expect(reasons.expired).toContain("expired")
    expect(reasons.staleBlock).toContain("pinned to block")
    expect(reasons.belowIntrinsic).toContain("below intrinsic gas")
    expect(reasons.pinnedToHead).toBe("simulated")
    expect(reasons.badData).toContain("Invalid hex calldata")
  })

  it("a transfer the sender cannot fund halts in the EVM with insufficientBalance", async () => {
    const outcome = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.simulate(tx({ to: BOB, data: "0x", valueWei: 2n * ONE_ETH }), { nowMs: NOW })
      }),
    )
    expect(outcome.receipt.succeeded).toBe(false)
    expect(outcome.execution.haltReason).toBe("insufficientBalance")
  })

  it("light_client mode refuses to simulate instead of inventing a result", async () => {
    const exit = await runNode(
      { mode: "light_client", chainId: 8453 },
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* Effect.exit(node.simulate(tx({ to: DEV_COUNTER, data: INCREMENT }), { nowMs: NOW }))
      }),
    )
    expect(Exit.isFailure(exit)).toBe(true)
  })

  it("the local state root matches Anvil for the same accounts", () => {
    // Root of block 1 on `anvil --init` with this allocation, Anvil's CREATE2 deployer, and
    // one funded dev account (Foundry 1.5.1).
    const genesis = MemoryState.fromGenesis({
      "0x00000000000000000000000000000000000000c1": {
        balanceWei: 5n,
        nonce: 1,
        bytecode: "0x60016000f3",
        storage: {
          [padUint256Hex(0n)]: padUint256Hex(7n),
          [padUint256Hex(255n)]: padUint256Hex(0x0123456789n),
        },
      },
      "0x00000000000000000000000000000000000000d2": { balanceWei: ONE_ETH },
      "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266": { balanceWei: ONE_ETH },
      "0x4e59b44847b379578588920ca78fbf26c0b4956c": {
        balanceWei: 0n,
        bytecode:
          "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3",
      },
    })
    expect(new OverlayState(memoryBaseState(genesis)).stateRoot(genesis)).toBe(
      "0xe0b354e717c71adce45d86adc4e08c8cbd8548667a4ff10530745cc6dd9719a7",
    )
  })
})

describe("@stax/node concurrent state writes", () => {
  /** Holds no code on the dev chain, so it accepts plain transfers. */
  const CAROL: EthAddress = "0xca401ca401ca401ca401ca401ca401ca401ca401"
  const TENTH = ONE_ETH / 10n
  const pay = (fields?: Partial<TransactionRequest>) => tx({ to: CAROL, data: "0x", valueWei: TENTH, ...fields })

  it("concurrent same-nonce executions commit exactly once", async () => {
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const genesisHead = yield* node.head()
        const attempts = yield* Effect.all(
          [pay(), pay({ valueWei: 2n * TENTH })].map((t) => Effect.result(node.executeTransaction(t, NOW))),
          { concurrency: "unbounded" },
        )
        return {
          genesisHead,
          attempts,
          head: yield* node.head(),
          alice: yield* node.getAccount(ALICE),
          carol: yield* node.getAccount(CAROL),
        }
      }),
    )
    const [first, second] = result.attempts
    expect(first!._tag).toBe("Success")
    expect(second!._tag).toBe("Failure")
    if (first!._tag !== "Success" || second!._tag !== "Failure") throw new Error("unreachable")
    expect(second!.failure).toBeInstanceOf(NodeReadError)
    expect(second!.failure.reason).toContain("Nonce mismatch")
    expect(result.head.number).toBe(result.genesisHead.number + 1n)
    expect(result.carol.balanceWei).toBe(TENTH)
    expect(result.alice.nonce).toBe(1)
    expect(result.alice.balanceWei).toBe(ONE_ETH - TENTH - first!.success.feeWei)
  })

  it("concurrent senders to one recipient credit both transfers", async () => {
    const result = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const genesisHead = yield* node.head()
        const outcomes = yield* Effect.all(
          [node.executeTransaction(pay(), NOW), node.executeTransaction(pay({ from: BOB }), NOW)],
          { concurrency: "unbounded" },
        )
        return { genesisHead, outcomes, head: yield* node.head(), carol: yield* node.getAccount(CAROL) }
      }),
    )
    expect(result.outcomes.map((o) => o.receipt.succeeded)).toEqual([true, true])
    expect(result.carol.balanceWei).toBe(2n * TENTH)
    expect(result.head.number).toBe(result.genesisHead.number + 2n)
  })

  it("every other state writer waits for an execution that is already running", async () => {
    const race = (write: (node: StaxNodeShape) => Effect.Effect<unknown, NodeReadError>) =>
      runNode(
        LOCAL_CONFIG,
        Effect.gen(function* () {
          const node = yield* StaxNode
          const finished: Array<string> = []
          yield* Effect.all(
            [
              Effect.tap(node.executeTransaction(pay(), NOW), () => Effect.sync(() => finished.push("execute"))),
              Effect.tap(write(node), () => Effect.sync(() => finished.push("write"))),
            ],
            { concurrency: "unbounded" },
          )
          return { finished, alice: yield* node.getAccount(ALICE), carol: yield* node.getAccount(CAROL) }
        }),
      )
    const minted = await race((node) => node.setBalance(CAROL, 5n * ONE_ETH))
    expect(minted.carol.balanceWei).toBe(5n * ONE_ETH)
    expect(minted.alice.nonce).toBe(1)
    const reset = await race((node) => node.resetFork())
    expect(reset.carol.balanceWei).toBe(0n)
    expect(reset.alice.nonce).toBe(0)
    expect(reset.alice.balanceWei).toBe(ONE_ETH)
    const deployed = await race((node) => node.deployBytecode(CAROL, "0x00"))
    const stored = await race((node) => node.setStorageAt(CAROL, padUint256Hex(0n), padUint256Hex(1n)))
    const advanced = await race((node) => node.advanceEpoch())
    for (const { finished } of [minted, reset, deployed, stored, advanced]) {
      expect(finished).toEqual(["execute", "write"])
    }
  })

  it("a slow first read of the fork does not discard a write made while it was pinning", async () => {
    const { config } = forkConfig()
    let chainIdRequests = 0
    const upstream: UpstreamRpc = {
      request: (method, params) =>
        // Only the first pin attempt, which belongs to the read, is slow.
        method === "eth_chainId" && ++chainIdRequests === 1
          ? Effect.andThen(Effect.sleep(50), config.upstream!.request(method, params))
          : config.upstream!.request(method, params),
    }
    const alice = await runNode(
      { ...config, upstream },
      Effect.gen(function* () {
        const node = yield* StaxNode
        yield* Effect.all([node.head(), node.setBalance(ALICE, 100n * ONE_ETH)], { concurrency: "unbounded" })
        return yield* node.getAccount(ALICE)
      }),
    )
    expect(chainIdRequests).toBe(2)
    expect(alice.balanceWei).toBe(100n * ONE_ETH)
  })

  it("a write made during a slow simulation does not leak into its receipt", async () => {
    const { config } = forkConfig()
    const upstream: UpstreamRpc = {
      request: (method, params) =>
        // The sender is read after the simulation has decided whether the fork was edited.
        method === "eth_getBalance"
          ? Effect.andThen(Effect.sleep(50), config.upstream!.request(method, params))
          : config.upstream!.request(method, params),
    }
    const { outcome, after } = await runNode(
      { ...config, upstream },
      Effect.gen(function* () {
        const node = yield* StaxNode
        const [outcome] = yield* Effect.all(
          [
            node.simulate(tx({ to: DEV_COUNTER, data: INCREMENT, nonce: 7 }), { nowMs: NOW }),
            Effect.andThen(
              Effect.sleep(10),
              node.setStorageAt(DEV_COUNTER, padUint256Hex(0n), padUint256Hex(900n)),
            ),
          ],
          { concurrency: "unbounded" },
        )
        const after = yield* node.simulate(tx({ to: DEV_COUNTER, data: INCREMENT, nonce: 7 }), { nowMs: NOW })
        return { outcome, after }
      }),
    )
    expect(BigInt(outcome.execution.output)).toBe(42n)
    expect(outcome.receipt.stateOverridden).toBe(false)
    expect(BigInt(after.execution.output)).toBe(901n)
    expect(after.receipt.stateOverridden).toBe(true)
  })
})

describe("@stax/node pinned fork execution", () => {
  it("executes against upstream state pinned to the real block hash", async () => {
    const { config, requests } = forkConfig()
    const result = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const outcome = yield* node.simulate(tx({ to: DEV_COUNTER, data: INCREMENT, nonce: 7 }), { nowMs: NOW })
        const code = yield* node.getBytecode(DEV_COUNTER)
        const codeAgain = yield* node.getBytecode(DEV_COUNTER)
        return { outcome, hash: yield* node.blockHash(), code, codeAgain }
      }),
    )
    // The receipt carries the upstream block hash, never a locally derived one.
    expect(result.hash).toBe(FORK_HASH)
    expect(result.outcome.receipt.blockHash).toBe(FORK_HASH)
    expect(result.outcome.receipt.forkBlockNumber).toBe(31_000_000n)
    expect(result.outcome.receipt.executionKind).toBe("local_fork_lazy")
    expect(result.outcome.receipt.trustTier).toBe("T1")
    expect(result.outcome.receipt.stateOverridden).toBe(false)
    // The EVM incremented the upstream value 41.
    expect(BigInt(result.outcome.execution.output)).toBe(42n)
    expect(result.outcome.execution.storageChanges[0]).toMatchObject({ before: 41n, after: 42n })
    // The base fee comes from the pinned header.
    expect(result.outcome.gasPriceWei).toBe(104_000_000n)

    const stateReads = requests.filter((r) => r.method.startsWith("eth_get") && r.method !== "eth_getBlockByNumber")
    expect(stateReads.length).toBeGreaterThan(0)
    for (const read of stateReads) {
      expect(read.params[read.params.length - 1]).toEqual({ blockHash: FORK_HASH, requireCanonical: true })
    }
    // Code at a block hash is immutable: the second read is served from the cache.
    expect(result.code.bytecode).toBe(DEV_CONTRACT_BYTECODE.DevCounter)
    expect(result.codeAgain.target).toBe("lru_cache")
    expect(requests.filter((r) => r.method === "eth_getCode" && r.params[0] === DEV_COUNTER)).toHaveLength(1)
  })

  it("charges the EIP-7623 calldata floor on a Prague-or-later fork, and not on the Cancun local chain", async () => {
    const data: HexString = `0x${"ff".repeat(100)}`
    const { config } = forkConfig()
    const forked = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.simulate(tx({ to: BOB, data, nonce: 7 }), { nowMs: NOW })
      }),
    )
    const local = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.simulate(tx({ to: BOB, data }), { nowMs: NOW })
      }),
    )
    // 100 non-zero bytes: 16 gas each before Prague, a floor of 40 gas each from Prague on.
    expect(local.receipt.gasUsed).toBe(21_000n + 16n * 100n)
    expect(forked.receipt.gasUsed).toBe(21_000n + 40n * 100n)
  })

  it("a local write on the fork drops the receipt to T0 and marks it overridden", async () => {
    const { config } = forkConfig()
    const receipt = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        yield* node.setBalance(ALICE, 100n * ONE_ETH)
        return yield* node.simulateBeforeSign(tx({ to: DEV_COUNTER, data: INCREMENT, nonce: 7 }), NOW)
      }),
    )
    expect(receipt.succeeded).toBe(true)
    expect(receipt.executionKind).toBe("local_fork_lazy")
    expect(receipt.stateOverridden).toBe(true)
    expect(receipt.trustTier).toBe("T0")
  })

  it("refuses a fork without an upstream, without a pin, or on the wrong chain", async () => {
    const build = (config: StaxNodeConfig) =>
      Effect.runPromiseExit(
        Effect.gen(function* () {
          return yield* StaxNode
        }).pipe(Effect.provide(StaxNodeLayer(config).pipe(Layer.provide(ExecutionEngineLocal)))),
      )
    expect(Exit.isFailure(await build({ mode: "trusted_fork", chainId: 8453, forkBlockNumber: 1n }))).toBe(true)
    const { config } = forkConfig()
    expect(Exit.isFailure(await build({ mode: "trusted_fork", chainId: 8453, upstream: config.upstream! }))).toBe(true)

    const wrongChain = await runNode(
      { ...config, chainId: 1 },
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* node.blockHash().pipe(Effect.match({ onFailure: (e) => e.reason, onSuccess: (h) => h }))
      }),
    )
    expect(wrongChain).toContain("upstream is chain 8453")
  })
})

describe("@stax/node untrusted genesis and upstream input", () => {
  it("rejects a malformed genesis allocation instead of building a wrong chain", () => {
    const ok = { balanceWei: 1n }
    expect(() => MemoryState.fromGenesis({ "0x1234": ok })).toThrow("Invalid genesis address")
    expect(() => MemoryState.fromGenesis({ [ALICE]: { balanceWei: -1n } })).toThrow("Invalid genesis balance")
    expect(() => MemoryState.fromGenesis({ [ALICE]: { balanceWei: 1n, nonce: 1.5 } })).toThrow("Invalid genesis nonce")
    expect(() => MemoryState.fromGenesis({ [ALICE]: { balanceWei: 1n, bytecode: "0x6" } })).toThrow(
      "Invalid genesis bytecode",
    )
    expect(() => MemoryState.fromGenesis({ [ALICE]: { balanceWei: 1n, storage: { nope: padUint256Hex(1n) } } })).toThrow(
      "Invalid genesis storage slot",
    )
    expect(() =>
      MemoryState.fromGenesis({ [ALICE]: { balanceWei: 1n, storage: { [padUint256Hex(0n)]: "seven" } } }),
    ).toThrow("Invalid genesis storage value")
  })

  it("fails closed when the upstream returns a missing, mismatched, or malformed block or account", async () => {
    const header = {
      number: "0x1d905c0",
      hash: FORK_HASH,
      parentHash: `0x${"ab".repeat(32)}`,
      stateRoot: `0x${"cd".repeat(32)}`,
      timestamp: "0x6924d800",
      gasLimit: "0x7270e00",
      baseFeePerGas: "0x3d0900",
      miner: "0x4200000000000000000000000000000000000011",
      mixHash: `0x${"ef".repeat(32)}`,
    }
    const attempt = (block: unknown, balance: unknown = "0x0") =>
      runNode(
        {
          mode: "trusted_fork",
          chainId: 8453,
          forkBlockNumber: 31_000_000n,
          upstream: {
            request: (method) =>
              Effect.succeed(
                method === "eth_chainId"
                  ? "0x2105"
                  : method === "eth_getBlockByNumber"
                    ? block
                    : method === "eth_getCode"
                      ? "0x"
                      : method === "eth_getBalance"
                        ? balance
                        : "0x0",
              ),
          },
        },
        Effect.gen(function* () {
          const node = yield* StaxNode
          return yield* node.getAccount(ALICE).pipe(
            Effect.match({ onFailure: (e) => e.reason, onSuccess: (a) => `balance ${a.balanceWei}` }),
          )
        }),
      )
    expect(await attempt(header)).toBe("balance 0")
    expect(await attempt(null)).toContain("not found")
    expect(await attempt({ ...header, hash: undefined })).toContain("no valid hash")
    expect(await attempt({ ...header, hash: `0x${"00".repeat(32)}` })).toContain("zero hash")
    expect(await attempt({ ...header, number: "0x1" })).toContain("upstream returned 1")
    expect(await attempt({ ...header, baseFeePerGas: undefined })).toContain("baseFeePerGas is not a hex quantity")
    expect(await attempt({ ...header, miner: "0x12" })).toContain("no valid miner")
    expect(await attempt(header, "12 ETH")).toContain("balance is not a hex quantity")
    expect(await attempt(header, null)).toContain("balance is not a hex quantity")
  })
})

describe("@stax/node signing boundary", () => {
  const counterTx = (nonce: number) => tx({ to: DEV_COUNTER, data: INCREMENT, nonce })
  const sign = (t: TransactionRequest, simulation: SimulationReceipt, nowMs = NOW + 1) =>
    Effect.gen(function* () {
      const wallet = yield* WalletService
      return yield* wallet.signTransaction({ tx: t, simulation, trigger: "user", nowMs }).pipe(
        Effect.match({
          onFailure: (e) => `refused: ${"reason" in e ? e.reason : e._tag}`,
          onSuccess: () => "signed",
        }),
      )
    })

  it("a mainnet wallet hard-rejects local, overridden, and locally modified fork receipts", async () => {
    const local = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const receipt = yield* node.simulateBeforeSign(counterTx(0), NOW)
        return { receipt, verdict: yield* sign(counterTx(0), receipt) }
      }),
    )
    expect(local.receipt.succeeded).toBe(true)
    expect(local.receipt.executionKind).toBe("local_evm")
    expect(local.receipt.trustTier).toBe("T0")
    expect(local.verdict).toContain("local development chain")

    const { config } = forkConfig()
    const fork = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const clean = yield* node.simulateBeforeSign(counterTx(7), NOW)
        const whatIf = yield* node.simulate(counterTx(7), {
          nowMs: NOW,
          overrides: { balances: { [ALICE]: 1_000n * ONE_ETH } },
        })
        const codeOverride = yield* node.simulate(counterTx(7), {
          nowMs: NOW,
          overrides: { code: { [DEV_COUNTER]: DEV_CONTRACT_BYTECODE.DevAlwaysRevert } },
        })
        const cleanVerdict = yield* sign(counterTx(7), clean)
        const whatIfVerdict = yield* sign(counterTx(7), whatIf.receipt)
        yield* node.setStorageAt(DEV_COUNTER, padUint256Hex(0n), padUint256Hex(1n))
        const modified = yield* node.simulateBeforeSign(counterTx(7), NOW)
        return {
          cleanVerdict,
          whatIfVerdict,
          whatIf: whatIf.receipt,
          codeOverrideStatus: codeOverride.execution.revertReason,
          modifiedVerdict: yield* sign(counterTx(7), modified),
        }
      }),
    )
    // Unmodified state at a pinned real block hash is the only receipt a mainnet wallet signs.
    expect(fork.cleanVerdict).toBe("signed")
    expect(fork.whatIf.succeeded).toBe(true)
    expect(fork.whatIf.stateOverridden).toBe(true)
    expect(fork.whatIf.trustTier).toBe("T0")
    expect(fork.whatIfVerdict).toContain("state overrides")
    // A code override really executes the overriding bytecode.
    expect(fork.codeOverrideStatus).toBe("Stax: always reverts")
    expect(fork.modifiedVerdict).toContain("state overrides")
  })

  it("a local development wallet signs local receipts but never overridden or fork receipts", async () => {
    const local = await runNode(
      LOCAL_CONFIG,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const receipt = yield* node.simulateBeforeSign(counterTx(0), NOW)
        const whatIf = yield* node.simulate(counterTx(0), { nowMs: NOW, overrides: { blockNumber: 5n } })
        return { ok: yield* sign(counterTx(0), receipt), whatIf: yield* sign(counterTx(0), whatIf.receipt) }
      }),
      "local_dev",
    )
    expect(local.ok).toBe("signed")
    expect(local.whatIf).toContain("state overrides")

    const { config } = forkConfig()
    const fork = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        return yield* sign(counterTx(7), yield* node.simulateBeforeSign(counterTx(7), NOW))
      }),
      "local_dev",
    )
    expect(fork).toContain("signs only local_evm receipts")
  })

  it("rejects expired, tampered, mismatched, and never-executed receipts", async () => {
    const { config } = forkConfig()
    const verdicts = await runNode(
      config,
      Effect.gen(function* () {
        const node = yield* StaxNode
        const wallet = yield* WalletService
        const t = counterTx(7)
        const receipt = yield* node.simulateBeforeSign(t, NOW)
        const reattest = (r: Omit<SimulationReceipt, "attestation">) =>
          Effect.promise(async () => ({ ...r, attestation: await createSimulationAttestation(r, SECRET) }))
        const { attestation: _attestation, ...unsigned } = receipt

        // The envelope names a different block than the one the receipt executed against.
        const envelope = normalizeTransactionEnvelope(t, `0x${"12".repeat(32)}`, t.expiresAt!)
        const mismatched = yield* wallet
          .approveEnvelope({ envelope, simulation: receipt, trigger: "user", nowMs: NOW + 1 })
          .pipe(Effect.match({ onFailure: (e) => `refused: ${e._tag}`, onSuccess: () => "approved" }))

        return {
          expired: yield* sign(t, receipt, NOW + 30_001),
          // Upgrading the tier without the node's key breaks the attestation.
          forgedTier: yield* sign(t, { ...receipt, trustTier: "T2", executionKind: "proven" }),
          forgedOverride: yield* sign(t, { ...receipt, stateOverridden: true, trustTier: "T0" }),
          // Even a validly attested receipt is refused when its tier contradicts its kind.
          inconsistent: yield* sign(t, yield* reattest({ ...unsigned, trustTier: "T2" })),
          neverExecuted: yield* sign(
            t,
            yield* reattest({ ...unsigned, executionKind: "estimator_only" as never }),
          ),
          legacyKind: yield* sign(t, yield* reattest({ ...unsigned, executionKind: "fork_execution" as never })),
          otherTx: yield* sign({ ...t, valueWei: 1n }, receipt),
          mismatched,
          missing: yield* wallet
            .signTransaction({ tx: t, simulation: undefined, trigger: "user", nowMs: NOW })
            .pipe(Effect.match({
          onFailure: (e) => `refused: ${"reason" in e ? e.reason : e._tag}`,
          onSuccess: () => "signed",
        })),
        }
      }),
    )
    expect(verdicts.expired).toContain("expired")
    expect(verdicts.forgedTier).toContain("attestation")
    expect(verdicts.forgedOverride).toContain("state overrides")
    expect(verdicts.inconsistent).toContain("does not match executionKind")
    expect(verdicts.neverExecuted).toContain("not real EVM execution")
    expect(verdicts.legacyKind).toContain("not real EVM execution")
    expect(verdicts.otherTx).toContain("refused")
    expect(verdicts.mismatched).toBe("refused: EnvelopeMismatchError")
    expect(verdicts.missing).toContain("refused")
  })
})

describe("@stax/node immutable cache keys", () => {
  const CONTRACT: EthAddress = "0x3333333333333333333333333333333333333333"
  const HASH_A: Bytes32 = `0x${"a1".repeat(32)}`
  const HASH_B: Bytes32 = `0x${"b2".repeat(32)}`

  it("keys by block hash, so a reorged block never serves its cached bytecode", () => {
    const cache = new EpochStateCache()
    // Block A is cached, then reorged out. Block B replaces it at the same height.
    cache.setImmutable(formatImmutableCacheKey(8453, HASH_A, CONTRACT), "0x6001")
    expect(cache.getImmutable(formatImmutableCacheKey(8453, HASH_B, CONTRACT))).toBeUndefined()
    cache.setImmutable(formatImmutableCacheKey(8453, HASH_B, CONTRACT), "0x6002")
    expect(cache.getImmutable(formatImmutableCacheKey(8453, HASH_A, CONTRACT))).toBe("0x6001")
    expect(cache.getImmutable(formatImmutableCacheKey(8453, HASH_B, CONTRACT))).toBe("0x6002")

    expect(formatImmutableCacheKey(8453, HASH_A, CONTRACT)).toBe(`8453:${HASH_A}:${CONTRACT}`)
    expect(formatImmutableCacheKey(8453, HASH_A.toUpperCase().replace("0X", "0x"), CONTRACT)).toBe(
      formatImmutableCacheKey(8453, HASH_A, CONTRACT),
    )
    expect(formatImmutableCacheKey(1, HASH_A, CONTRACT)).not.toBe(formatImmutableCacheKey(8453, HASH_A, CONTRACT))
  })

  it("refuses a block number, a zero hash, or malformed input as the block identity", () => {
    expect(() => formatImmutableCacheKey(8453, "25000000", CONTRACT)).toThrow()
    expect(() => formatImmutableCacheKey(8453, "0x17d7840", CONTRACT)).toThrow()
    expect(() => formatImmutableCacheKey(8453, `0x${"00".repeat(32)}`, CONTRACT)).toThrow()
    expect(() => formatImmutableCacheKey(8453, 25_000_000n as never, CONTRACT)).toThrow()
  })
})

describe("simulation heuristics are gone", () => {
  it("no source file references the deleted estimator, revert-prefix check, or fabricated hash", () => {
    const repoRoot = path.resolve(import.meta.dir, "../../..")
    const banned = [
      ["estimate", "ExecutionGas"],
      ["bytecode", "AlwaysReverts"],
      ["computeFork", "BlockHash"],
      ["SEEDED_CONTRACT", "_BYTECODES"],
      ["buildDispatcher", "Bytecode"],
    ].map((parts) => parts.join(""))
    const hits: Array<string> = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === "artifacts" || name.startsWith(".")) continue
        const full = path.join(dir, name)
        if (statSync(full).isDirectory()) {
          walk(full)
        } else if (/\.(ts|tsx|mts|mjs|js|vibe|lean|py|smt2|md|txt|json)$/.test(name)) {
          const text = readFileSync(full, "utf8")
          for (const word of banned) {
            if (text.includes(word)) hits.push(`${path.relative(repoRoot, full)}: ${word}`)
          }
        }
      }
    }
    for (const top of ["packages", "apps", "fuzz", "scripts", "benchmarks", "formal", "verify", "docs", "infra"]) {
      walk(path.join(repoRoot, top))
    }
    expect(hits).toEqual([])
  })
})
