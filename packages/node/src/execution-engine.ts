import { Context, Effect, Layer } from "effect"
import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import {
  CallEngine,
  buildCallFrameTree,
  decodeErrorStringRevert,
  engineSupportsFeature,
  FEATURE_TRACE,
  FEATURE_TRACE_CALL_MEMORY,
  intrinsicGas,
  wasmCallEngine,
  WasmSource,
  type B20Version,
  type CallAccount,
  type CallCode,
  type CallDoneOutcome,
  type CallFrame,
  type CallHardfork,
  type CallSlot,
  type CallTraceStep,
} from "@tevm/effect/replay"
import { NodeReadError, type Bytes32, type EthAddress, type HexString } from "@stax/core"

/**
 * Real EVM execution for `@stax/node`.
 *
 * `ExecutionEngine` runs one transaction through the ZEVM interpreter compiled to
 * WebAssembly (`@tevm/effect/zevm-call.wasm`). The interpreter is stateless: it receives
 * the pre-state it needs and answers either `Done` or `Missing`. This module feeds it
 * state from a `WorldStateReader` until it answers `Done`, then reports gas, return data,
 * revert data, logs, storage writes, balance changes, and the call frame tree. Nothing
 * here estimates or infers an outcome. Every field comes from the interpreter.
 */

export const EMPTY_CODE_HASH: Bytes32 =
  "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
const ZERO_ADDRESS: EthAddress = "0x0000000000000000000000000000000000000000"
const MAX_MISSING_ROUNDS = 512
const TRACE_STEP_LIMIT = 1_000_000

export interface WorldAccount {
  readonly nonce: bigint
  readonly balance: bigint
  readonly code: HexString
}

/** Pre-state source. A local chain answers from memory. A fork answers from a pinned block. */
export interface WorldStateReader {
  readonly account: (address: EthAddress) => Effect.Effect<WorldAccount, NodeReadError>
  readonly storage: (address: EthAddress, slot: bigint) => Effect.Effect<bigint, NodeReadError>
  readonly blockHash: (blockNumber: bigint) => Effect.Effect<Bytes32, NodeReadError>
}

export interface BlockEnv {
  readonly chainId: bigint
  readonly number: bigint
  readonly timestamp: bigint
  readonly gasLimit: bigint
  readonly coinbase: EthAddress
  readonly prevRandao: Bytes32
  readonly baseFee: bigint
  readonly hardfork: CallHardfork
  /** RIP-7212 P256VERIFY precompile enabled. */
  readonly p256Verify: boolean
  /** Base B20 precompile version, 0 when disabled. */
  readonly b20: B20Version
}

export interface ExecutionTransaction {
  readonly from: EthAddress
  readonly to: EthAddress
  readonly data: HexString
  readonly value: bigint
  readonly gasLimit: bigint
  /** Effective gas price paid by `from`, in wei. */
  readonly gasPrice: bigint
}

export interface ExecutionLog {
  readonly address: EthAddress
  readonly topics: ReadonlyArray<Bytes32>
  readonly data: HexString
  /** Index into `ExecutionResult.frames` of the frame that emitted the log. */
  readonly frameIndex: number
}

export interface ExecutionStorageChange {
  readonly address: EthAddress
  readonly slot: bigint
  readonly before: bigint
  readonly after: bigint
  /** Index into `ExecutionResult.frames` of the frame that last wrote the slot. */
  readonly frameIndex: number
}

export interface ExecutionAccountChange {
  readonly address: EthAddress
  readonly balanceBefore: bigint
  readonly balanceAfter: bigint
  readonly nonceBefore: bigint
  readonly nonceAfter: bigint
  /** New runtime code when the transaction created or replaced it. */
  readonly code: HexString | undefined
  readonly deleted: boolean
}

export interface ExecutionFrame {
  readonly index: number
  /** 0 for the transaction's top-level call. */
  readonly depth: number
  readonly parentIndex: number | undefined
  readonly type: CallFrame["type"]
  readonly from: EthAddress
  readonly to: EthAddress | undefined
  readonly value: bigint
  readonly gas: bigint
  readonly gasUsed: bigint
  readonly input: HexString
  readonly output: HexString
  readonly error: string | undefined
  readonly revertReason: string | undefined
  /** True when this frame or an ancestor failed, so its writes and logs were discarded. */
  readonly reverted: boolean
}

export type ExecutionStatus = "success" | "revert" | "halt"

export interface ExecutionResult {
  readonly status: ExecutionStatus
  /** Interpreter halt reason, for example `outOfGas`. `none` unless `status` is `halt`. */
  readonly haltReason: string
  /** Total gas charged to the sender: intrinsic plus execution, minus the refund. */
  readonly gasUsed: bigint
  readonly intrinsicGas: bigint
  readonly gasRefund: bigint
  readonly output: HexString
  /** Decoded Solidity `Error(string)` message when the top-level call reverted with one. */
  readonly revertReason: string | undefined
  readonly logs: ReadonlyArray<ExecutionLog>
  readonly storageChanges: ReadonlyArray<ExecutionStorageChange>
  readonly accountChanges: ReadonlyArray<ExecutionAccountChange>
  readonly frames: ReadonlyArray<ExecutionFrame>
  /** True when the opcode trace hit the step limit, so frames may be incomplete. */
  readonly traceTruncated: boolean
  readonly engine: { readonly name: string; readonly abiVersion: number }
}

export interface ExecutionEngineShape {
  readonly info: { readonly name: string; readonly abiVersion: number }
  /**
   * Executes `tx` as a transaction: charges intrinsic gas, runs the call, applies the
   * EIP-3529 refund cap, and returns the resulting state changes without committing them.
   * The caller validates nonce and upfront balance. Fee movements are not part of
   * `accountChanges`.
   */
  readonly execute: (
    tx: ExecutionTransaction,
    env: BlockEnv,
    state: WorldStateReader,
  ) => Effect.Effect<ExecutionResult, NodeReadError>
}

export class ExecutionEngine extends Context.Service<ExecutionEngine, ExecutionEngineShape>()(
  "@stax/node/ExecutionEngine",
) {}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length >> 1)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function bytesToHex(bytes: Uint8Array): HexString {
  let out = "0x"
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i]!.toString(16).padStart(2, "0")
  return out
}

/** Keccak-256 of contract code, as the EVM computes `EXTCODEHASH`. */
export function codeHashOf(code: HexString): Bytes32 {
  if (code.length <= 2) return EMPTY_CODE_HASH
  return bytesToHex(keccak256(hexToBytes(code)))
}

function slotKey(address: string, slot: bigint): string {
  return `${address}:${slot.toString(16)}`
}

function compareHex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

interface PreState {
  readonly accounts: Map<string, CallAccount>
  readonly worldAccounts: Map<string, WorldAccount>
  readonly storage: Map<string, CallSlot>
  readonly codes: Map<string, CallCode>
  readonly blockHashes: Map<bigint, string>
}

function snapshot(pre: PreState) {
  return {
    accounts: [...pre.accounts.values()].sort((a, b) => compareHex(a.address, b.address)),
    storage: [...pre.storage.values()].sort((a, b) =>
      a.address === b.address ? (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0) : compareHex(a.address, b.address),
    ),
    codes: [...pre.codes.values()].sort((a, b) => compareHex(a.hash, b.hash)),
    blockHashes: [...pre.blockHashes.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([number, hash]) => ({ number, hash })),
  }
}

const OP_SSTORE = 0x55
const OP_LOG0 = 0xa0
const OP_LOG4 = 0xa4
const OP_CREATE = 0xf0
const OP_CALL = 0xf1
const OP_CALLCODE = 0xf2
const OP_DELEGATECALL = 0xf4
const OP_CREATE2 = 0xf5
const OP_STATICCALL = 0xfa
const OP_SELFDESTRUCT = 0xff

function callStackNeeded(op: number): number | undefined {
  if (op === OP_CALL || op === OP_CALLCODE) return 7
  if (op === OP_DELEGATECALL || op === OP_STATICCALL) return 6
  if (op === OP_CREATE) return 3
  if (op === OP_CREATE2) return 4
  return undefined
}

function flattenFrames(root: CallFrame): Array<ExecutionFrame> {
  const out: Array<ExecutionFrame> = []
  const stack: Array<{ frame: CallFrame; depth: number; parent: number | undefined; failed: boolean }> = [
    { frame: root, depth: 0, parent: undefined, failed: false },
  ]
  while (stack.length > 0) {
    const item = stack.pop()!
    const reverted = item.failed || item.frame.error !== undefined
    const index = out.length
    out.push({
      index,
      depth: item.depth,
      parentIndex: item.parent,
      type: item.frame.type,
      from: item.frame.from.toLowerCase(),
      to: item.frame.to?.toLowerCase(),
      value: item.frame.value ?? 0n,
      gas: item.frame.gas,
      gasUsed: item.frame.gasUsed,
      input: bytesToHex(item.frame.input),
      output: bytesToHex(item.frame.output),
      error: item.frame.error,
      revertReason: item.frame.revertReason,
      reverted,
    })
    for (let i = item.frame.calls.length - 1; i >= 0; i -= 1) {
      stack.push({ frame: item.frame.calls[i]!, depth: item.depth + 1, parent: index, failed: reverted })
    }
  }
  return out
}

interface StepAttribution {
  /** Frame index of each LOG step, in emission order. */
  readonly logFrames: ReadonlyArray<number>
  /** Frame index of the last SSTORE to each `address:slot`. */
  readonly lastWriter: ReadonlyMap<string, number>
}

/**
 * Walks the opcode trace with the same frame-opening rules as `buildCallFrameTree`, so the
 * n-th frame opened here is `frames[n]`. Records which frame emitted each log and which
 * frame last wrote each storage slot. Writes and logs inside reverted frames are skipped,
 * because the EVM discards them.
 */
function attributeSteps(
  steps: ReadonlyArray<CallTraceStep>,
  frames: ReadonlyArray<ExecutionFrame>,
  topStorageAddress: EthAddress,
): StepAttribution {
  const logFrames: Array<number> = []
  const lastWriter = new Map<string, number>()
  const open: Array<{ index: number; depth: number; storage: EthAddress }> = [
    { index: 0, depth: 1, storage: topStorageAddress },
  ]
  let opened = 0
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!
    while (open.length > 1 && open[open.length - 1]!.depth > step.depth) open.pop()
    const frame = open[open.length - 1]!
    if (step.depth !== frame.depth || step.error !== "none") continue
    const needed = callStackNeeded(step.op)
    if (needed !== undefined) {
      if (step.stack.length < needed) continue
      opened += 1
      const child = frames[opened]
      const next = steps[i + 1]
      if (child !== undefined && next !== undefined && next.depth === step.depth + 1) {
        const ownStorage = step.op === OP_DELEGATECALL || step.op === OP_CALLCODE ? frame.storage : child.to ?? ZERO_ADDRESS
        open.push({ index: opened, depth: step.depth + 1, storage: ownStorage })
      }
      continue
    }
    if (step.op === OP_SELFDESTRUCT) {
      if (step.stack.length > 0) opened += 1
      continue
    }
    const reverted = frames[frame.index]?.reverted ?? true
    if (reverted) continue
    if (step.op === OP_SSTORE && step.stack.length >= 2) {
      const slot = step.stack[step.stack.length - 1]!
      lastWriter.set(slotKey(frame.storage, slot), frame.index)
    } else if (step.op >= OP_LOG0 && step.op <= OP_LOG4) {
      logFrames.push(frame.index)
    }
  }
  return { logFrames, lastWriter }
}

/** EIP-7623 floor: 21,000 plus 10 gas per calldata token. A zero byte is 1 token, any other byte 4. */
function calldataFloorGas(input: Uint8Array): bigint {
  let tokens = 0n
  for (let i = 0; i < input.length; i += 1) tokens += input[i] === 0 ? 1n : 4n
  return 21_000n + 10n * tokens
}

function engineFailure(reason: string): NodeReadError {
  return new NodeReadError({ method: "ExecutionEngine.execute", reason })
}

/** Builds `ExecutionEngine` on top of the ZEVM `CallEngine`. */
export const ExecutionEngineLive: Layer.Layer<ExecutionEngine, never, CallEngine> = Layer.effect(
  ExecutionEngine,
  Effect.gen(function* () {
    const engine = yield* CallEngine
    const info = { name: engine.info.name, abiVersion: engine.info.abiVersion }
    const canTrace = engineSupportsFeature(engine.info, FEATURE_TRACE)
    const callMemory = engineSupportsFeature(engine.info, FEATURE_TRACE_CALL_MEMORY)

    const loadAccount = (pre: PreState, state: WorldStateReader, rawAddress: string) =>
      Effect.gen(function* () {
        const address = rawAddress.toLowerCase()
        if (pre.accounts.has(address)) return
        const account = yield* state.account(address)
        const code = account.code.toLowerCase()
        const codeHash = codeHashOf(code)
        pre.worldAccounts.set(address, { ...account, code })
        pre.accounts.set(address, {
          address,
          nonce: account.nonce,
          balance: account.balance,
          codeHash,
          storageComplete: false,
        })
        pre.codes.set(codeHash, { hash: codeHash, code })
      })

    const loadSlot = (pre: PreState, state: WorldStateReader, rawAddress: string, slot: bigint) =>
      Effect.gen(function* () {
        const address = rawAddress.toLowerCase()
        const key = slotKey(address, slot)
        if (pre.storage.has(key)) return
        const value = yield* state.storage(address, slot)
        pre.storage.set(key, { address, slot, value })
      })

    const runToCompletion = (
      pre: PreState,
      state: WorldStateReader,
      call: Parameters<typeof engine.execute>[0],
    ): Effect.Effect<CallDoneOutcome, NodeReadError> =>
      Effect.gen(function* () {
        for (let round = 0; round <= MAX_MISSING_ROUNDS; round += 1) {
          const outcome = yield* engine
            .execute(call, snapshot(pre))
            .pipe(
              Effect.mapError((err) =>
                engineFailure(
                  err._tag === "EngineRejected"
                    ? `ZEVM rejected the request (${err.name}): ${err.message}`
                    : err._tag === "MalformedResponse"
                      ? `ZEVM returned a malformed response at byte ${err.offset}: ${err.reason}`
                      : `ZEVM fault: ${err.reason}`,
                ),
              ),
            )
          if (outcome._tag === "Done") return outcome
          const before = pre.accounts.size + pre.storage.size + pre.blockHashes.size
          for (const address of outcome.accounts) yield* loadAccount(pre, state, address)
          for (const slot of outcome.storageSlots) yield* loadSlot(pre, state, slot.address, slot.slot)
          for (const number of outcome.blockHashes) {
            if (!pre.blockHashes.has(number)) pre.blockHashes.set(number, yield* state.blockHash(number))
          }
          for (const hash of outcome.codeHashes) {
            if (!pre.codes.has(hash.toLowerCase())) {
              return yield* Effect.fail(engineFailure(`ZEVM asked for unknown code hash ${hash}`))
            }
          }
          if (pre.accounts.size + pre.storage.size + pre.blockHashes.size === before) {
            return yield* Effect.fail(engineFailure("ZEVM asked again for state it was already given"))
          }
        }
        return yield* Effect.fail(
          engineFailure(`ZEVM still needed more state after ${MAX_MISSING_ROUNDS} rounds`),
        )
      })

    const execute: ExecutionEngineShape["execute"] = (tx, env, state) =>
      Effect.gen(function* () {
        const from = tx.from.toLowerCase()
        const to = tx.to.toLowerCase()
        const data = tx.data.toLowerCase()
        const inputBytes = hexToBytes(data)
        const intrinsic = intrinsicGas(inputBytes, false, true, 0, 0, 0)
        // EIP-7623 (Prague and later): calldata-heavy transactions pay at least this floor.
        const floorGas =
          env.hardfork === "prague" || env.hardfork === "osaka" ? calldataFloorGas(inputBytes) : 0n
        const minimumGas = intrinsic > floorGas ? intrinsic : floorGas
        if (tx.gasLimit < minimumGas) {
          return yield* Effect.fail(
            engineFailure(`gas limit ${tx.gasLimit.toString()} is below intrinsic gas ${minimumGas.toString()}`),
          )
        }
        const pre: PreState = {
          accounts: new Map(),
          worldAccounts: new Map(),
          storage: new Map(),
          codes: new Map([[EMPTY_CODE_HASH, { hash: EMPTY_CODE_HASH, code: "0x" }]]),
          blockHashes: new Map(),
        }
        yield* loadAccount(pre, state, from)
        yield* loadAccount(pre, state, to)
        yield* loadAccount(pre, state, env.coinbase)

        const done = yield* runToCompletion(pre, state, {
          kind: "call",
          caller: from,
          to,
          value: tx.value,
          gas: tx.gasLimit - intrinsic,
          input: data,
          salt: 0n,
          accessList: [],
          env: {
            hardfork: env.hardfork,
            p256Verify: env.p256Verify,
            b20: env.b20,
            chainId: env.chainId,
            blockNumber: env.number,
            timestamp: env.timestamp,
            blockGasLimit: env.gasLimit,
            coinbase: env.coinbase.toLowerCase(),
            prevRandao: env.prevRandao.toLowerCase(),
            baseFee: env.baseFee,
            blobBaseFee: 1n,
            origin: from,
            gasPrice: tx.gasPrice,
            blobHashes: [],
          },
          trace: canTrace
            ? { memory: !callMemory, callMemory, stack: true, limit: TRACE_STEP_LIMIT }
            : undefined,
        })

        const gasBeforeRefund = intrinsic + done.gasUsed
        const refundCap = gasBeforeRefund / 5n
        const gasRefund = done.gasRefund < refundCap ? done.gasRefund : refundCap
        const gasAfterRefund = gasBeforeRefund - gasRefund
        const gasUsed = gasAfterRefund > floorGas ? gasAfterRefund : floorGas
        const outputBytes = hexToBytes(done.output)
        const steps = done.trace?.steps ?? []

        const frames = flattenFrames(
          buildCallFrameTree(
            {
              from,
              to,
              value: tx.value,
              gasLimit: tx.gasLimit,
              data: inputBytes,
              status: done.status,
              haltReason: done.haltReason === "none" ? undefined : done.haltReason,
              gasUsed,
              output: outputBytes,
              createdAddress: done.createdAddress,
              steps,
            },
            { withLog: true },
          ),
        )
        const attribution = attributeSteps(steps, frames, to)
        const logsAligned = attribution.logFrames.length === done.logs.length

        const logs: Array<ExecutionLog> = done.logs.map((log, i) => ({
          address: log.address.toLowerCase(),
          topics: log.topics.map((t) => t.toLowerCase()),
          data: log.data.toLowerCase(),
          frameIndex: logsAligned ? attribution.logFrames[i]! : 0,
        }))

        const storageChanges: Array<ExecutionStorageChange> = []
        for (const slot of done.stateDiff.storage) {
          const address = slot.address.toLowerCase()
          const key = slotKey(address, slot.slot)
          yield* loadSlot(pre, state, address, slot.slot)
          const before = pre.storage.get(key)!.value
          if (before === slot.value) continue
          storageChanges.push({
            address,
            slot: slot.slot,
            before,
            after: slot.value,
            frameIndex: attribution.lastWriter.get(key) ?? 0,
          })
        }

        const newCodes = new Map(done.stateDiff.codes.map((c) => [c.hash.toLowerCase(), c.code.toLowerCase()]))
        const accountChanges: Array<ExecutionAccountChange> = []
        for (const change of done.stateDiff.accounts) {
          const address = change.address.toLowerCase()
          yield* loadAccount(pre, state, address)
          const before = pre.worldAccounts.get(address)!
          let code: HexString | undefined = undefined
          if (change.codeChanged) {
            code = newCodes.get(change.codeHash.toLowerCase()) ?? pre.codes.get(change.codeHash.toLowerCase())?.code
            if (code === undefined) {
              return yield* Effect.fail(
                engineFailure(`ZEVM changed code of ${address} without returning the new code`),
              )
            }
          }
          accountChanges.push({
            address,
            balanceBefore: before.balance,
            balanceAfter: change.deleted ? 0n : change.balance,
            nonceBefore: before.nonce,
            nonceAfter: change.deleted ? 0n : change.nonce,
            code: change.deleted ? "0x" : code,
            deleted: change.deleted,
          })
        }

        return {
          status: done.status,
          haltReason: done.haltReason,
          gasUsed,
          intrinsicGas: intrinsic,
          gasRefund,
          output: done.output.toLowerCase(),
          revertReason: done.status === "revert" ? decodeErrorStringRevert(outputBytes) : undefined,
          logs,
          storageChanges,
          accountChanges,
          frames,
          traceTruncated: done.trace?.truncated ?? !canTrace,
          engine: info,
        }
      })

    return { info, execute }
  }),
)

/**
 * `ExecutionEngine` backed by `zevm-call.wasm`. Pass the module bytes, a compiled module,
 * or a URL. Building the layer fails when the WebAssembly module cannot be loaded.
 */
export function ExecutionEngineWasm(source: WasmSource): Layer.Layer<ExecutionEngine, NodeReadError> {
  return ExecutionEngineLive.pipe(
    Layer.provide(
      wasmCallEngine(source).pipe(
        Layer.catch((err) =>
          Layer.effect(
            CallEngine,
            Effect.fail(
              new NodeReadError({ method: "ExecutionEngineWasm", reason: `ZEVM WASM unavailable: ${err.reason}` }),
            ),
          ),
        ),
      ),
    ),
  )
}

export { WasmSource }
