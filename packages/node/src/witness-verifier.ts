import { Effect } from "effect"
import { chainConfigForId, replayRulesAt } from "@tevm/effect/replay"
import { NodeReadError, type Bytes32, type EthAddress, type HexString } from "@stax/core"
import {
  assertNotRedirectResponse,
  assertSafeOutboundUrl,
  computeCanonicalEnvelopeDigest,
  computeTxDigest,
  createSimulationAttestation,
  normalizeTransactionEnvelope,
  trustTierFor,
  type AssetDelta,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
  type TransactionRequest,
} from "@stax/services"
import {
  ExecutionEngine,
  codeHashOf,
  type BlockEnv,
  type ExecutionResult,
  type WorldAccount,
  type WorldStateReader,
} from "./execution-engine.ts"
import { ZERO_BYTES32 } from "./world-state.ts"

/**
 * Closed-world verification of Tevm Cloud witness bundles.
 *
 * Tevm Cloud answers `POST /v1/witness` with a `WitnessBundle`: the call it ran, the block
 * it ran against, every account and storage slot the call read (`prestate`, `codes`), and
 * the SHA-256 `resultDigest` of its outcome. This module replays the call in
 * `zevm-call.wasm` against that state and nothing else. A read outside the witness fails
 * with `NodeReadError`; nothing here contacts an upstream node. When the local digest equals
 * the server's, it mints an HMAC-attested `witness_reexecution` receipt.
 *
 * Trust: the replay proves the server's claimed outcome follows from the witnessed state.
 * It does not prove the witnessed state is the chain's state at `block.hash`, because the
 * bundle carries no Merkle proofs against `block.stateRoot`. That is tier `T1`.
 */

export const TEVM_CLOUD_RESULT_DIGEST_DOMAIN = "tevm-cloud:run-result:v1"
/** Lifetime of a witness receipt, matching receipts minted by `StaxNode`. */
export const WITNESS_RECEIPT_TTL_MS = 60_000

/** Wire types of Tevm Cloud `@tevm-cloud/core` schema version 1. */
export interface TevmCloudLog {
  readonly address: HexString
  readonly topics: ReadonlyArray<HexString>
  readonly data: HexString
}

export interface TevmCloudCallOutcome {
  readonly callIndex: number
  readonly disposition: "success" | "revert" | "halt"
  readonly gasUsed: HexString
  readonly returnData: HexString
  readonly logs: ReadonlyArray<TevmCloudLog>
}

export interface TevmCloudBlockHeader {
  readonly number: HexString
  readonly hash: Bytes32
  readonly parentHash: Bytes32
  readonly timestamp: HexString
  readonly baseFeePerGas?: HexString
  readonly gasLimit: HexString
  readonly coinbase: EthAddress
  readonly stateRoot?: Bytes32
}

export interface TevmCloudCall {
  readonly from: EthAddress
  readonly to?: EthAddress
  readonly data?: HexString
  readonly value?: HexString
  readonly gas?: HexString
  readonly nonce?: HexString
}

export interface TevmCloudStateOverride {
  readonly balance?: HexString
  readonly nonce?: HexString
  readonly code?: HexString
  readonly state?: Readonly<Record<string, string>>
  readonly stateDiff?: Readonly<Record<string, string>>
}

export interface TevmCloudAccountPrestate {
  readonly balance?: HexString
  readonly nonce?: number
  readonly code?: HexString
  readonly codeHash?: Bytes32 | undefined
  readonly storage?: Readonly<Record<string, string>>
}

export interface TevmCloudWitnessBundle {
  readonly schemaVersion: 1
  readonly runDigest: Bytes32
  readonly resultDigest: Bytes32
  readonly chainId: number
  readonly block: TevmCloudBlockHeader
  readonly calls: ReadonlyArray<TevmCloudCall>
  readonly stateOverrides?: Readonly<Record<string, TevmCloudStateOverride>>
  readonly blockOverrides?: Readonly<Record<string, unknown>>
  readonly prestate: Readonly<Record<string, TevmCloudAccountPrestate>>
  readonly codes: Readonly<Record<string, HexString>>
  readonly claimedResult: {
    readonly chainId: number
    readonly block: TevmCloudBlockHeader
    readonly succeeded: boolean
    readonly totalGasUsed: HexString
    readonly outcomes: ReadonlyArray<TevmCloudCallOutcome>
  }
  readonly trustTier?: string
}

/** Body of `POST /v1/witness`. Tevm Cloud fills `genesisHash` and `limits` when omitted. */
export interface TevmCloudWitnessRequest {
  readonly chainId: number
  readonly blockTag?: string
  readonly blockHash?: Bytes32
  readonly mode?: "atomic" | "diagnostic"
  readonly calls: ReadonlyArray<TevmCloudCall>
  readonly stateOverrides?: Readonly<Record<string, TevmCloudStateOverride>>
}

export interface WitnessVerification {
  readonly receipt: SimulationReceipt
  readonly execution: ExecutionResult
  /** The outcome as Tevm Cloud encodes it, computed locally. */
  readonly outcome: TevmCloudCallOutcome
  readonly localResultDigest: Bytes32
}

export interface VerifyWitnessOptions {
  /** The transaction the receipt authorizes. It must be the witnessed call. */
  readonly tx: TransactionRequest
  readonly nowMs?: number
  /** HMAC key shared with the wallet. Defaults to the process-private key. */
  readonly attestationSecret?: string
}

const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/
const HEX_QUANTITY_RE = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/
const LOOSE_QUANTITY_RE = /^0x[0-9a-fA-F]{1,64}$/
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const UINT256_MAX = (1n << 256n) - 1n

const encoder = new TextEncoder()

function fail(method: string, reason: string): NodeReadError {
  return new NodeReadError({ method, reason })
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * Tevm Cloud's canonical JSON: object keys sorted by UTF-16 code unit, `undefined` members
 * dropped, bigints encoded as the string `bigint:<decimal>`. Byte-identical to
 * `canonicalJson` in `@tevm-cloud/core/digest.ts`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "bigint") return JSON.stringify(`bigint:${value.toString(10)}`)
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`
  }
  return "null"
}

/**
 * `computeResultDigest` from `@tevm-cloud/core/digest.ts`:
 * `sha256("tevm-cloud:run-result:v1\n" + canonicalJson(payload))`, hex with a `0x` prefix.
 */
export function computeTevmCloudResultDigest(input: {
  readonly chainId: number
  readonly blockHash: Bytes32
  readonly succeeded: boolean
  readonly totalGasUsed: string
  readonly outcomes: ReadonlyArray<TevmCloudCallOutcome>
}): Effect.Effect<Bytes32, NodeReadError> {
  const payload = {
    chainId: input.chainId,
    blockHash: input.blockHash.toLowerCase(),
    succeeded: input.succeeded,
    totalGasUsed: input.totalGasUsed.toLowerCase(),
    outcomes: input.outcomes.map((o) => ({
      callIndex: o.callIndex,
      disposition: o.disposition,
      gasUsed: o.gasUsed.toLowerCase(),
      returnData: o.returnData.toLowerCase(),
      logs: o.logs.map((l) => ({
        address: l.address.toLowerCase(),
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data.toLowerCase(),
      })),
    })),
  }
  const bytes = encoder.encode(`${TEVM_CLOUD_RESULT_DIGEST_DOMAIN}\n${canonicalJson(payload)}`)
  return Effect.tryPromise({
    try: () => crypto.subtle.digest("SHA-256", bytes),
    catch: (cause) => fail("computeTevmCloudResultDigest", `SHA-256 failed: ${errorText(cause)}`),
  }).pipe(
    Effect.map((digest) => {
      const arr = new Uint8Array(digest)
      let hex = "0x"
      for (let i = 0; i < arr.length; i += 1) hex += arr[i]!.toString(16).padStart(2, "0")
      return hex
    }),
  )
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Check = (value: unknown) => boolean
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isBytes32: Check = (v) => typeof v === "string" && BYTES32_RE.test(v)
const isAddress: Check = (v) => typeof v === "string" && ADDRESS_RE.test(v)
const isHexBytes: Check = (v) => typeof v === "string" && HEX_BYTES_RE.test(v)
const isQuantity: Check = (v) => typeof v === "string" && HEX_QUANTITY_RE.test(v)
const isLooseQuantity: Check = (v) => typeof v === "string" && LOOSE_QUANTITY_RE.test(v)

/**
 * Validates an untrusted `/v1/witness` response body. Returns the first problem found,
 * or `undefined` when the bundle is well formed and inside what this verifier replays.
 */
function witnessProblem(raw: unknown): string | undefined {
  if (!isRecord(raw)) return "witness bundle is not a JSON object"
  if (raw["schemaVersion"] !== 1) return `unsupported schemaVersion ${JSON.stringify(raw["schemaVersion"])}`
  for (const field of ["runDigest", "resultDigest"]) {
    if (!isBytes32(raw[field])) return `${field} is not a 32-byte hex string`
  }
  const chainId = raw["chainId"]
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0) {
    return `chainId is not a positive safe integer: ${JSON.stringify(chainId)}`
  }
  const blockProblem = headerProblem(raw["block"], "block")
  if (blockProblem !== undefined) return blockProblem

  const calls = raw["calls"]
  if (!Array.isArray(calls) || calls.length === 0) return "calls must be a non-empty array"
  if (calls.length !== 1) {
    return `closed-world verification replays exactly one call; the bundle has ${calls.length}`
  }
  const call = calls[0]
  if (!isRecord(call)) return "calls[0] is not an object"
  if (!isAddress(call["from"])) return "calls[0].from is not an address"
  if (!isAddress(call["to"])) return "calls[0].to is not an address; contract creation is not replayed"
  if (call["data"] !== undefined && !isHexBytes(call["data"])) return "calls[0].data is not hex bytes"
  for (const field of ["value", "gas", "nonce"]) {
    if (call[field] !== undefined && !isLooseQuantity(call[field])) return `calls[0].${field} is not a hex quantity`
  }

  if (raw["blockOverrides"] !== undefined) {
    return "blockOverrides are not replayed: Tevm Cloud executes without them, so the digest cannot bind them"
  }
  const overrides = raw["stateOverrides"]
  if (overrides !== undefined) {
    if (!isRecord(overrides)) return "stateOverrides is not an object"
    for (const [address, entry] of Object.entries(overrides)) {
      if (!isAddress(address)) return `stateOverrides address ${address} is not an address`
      if (!isRecord(entry)) return `stateOverrides[${address}] is not an object`
      if (entry["balance"] !== undefined && !isLooseQuantity(entry["balance"])) return `stateOverrides[${address}].balance is not a hex quantity`
      if (entry["nonce"] !== undefined && !isLooseQuantity(entry["nonce"])) return `stateOverrides[${address}].nonce is not a hex quantity`
      if (entry["code"] !== undefined && !isHexBytes(entry["code"])) return `stateOverrides[${address}].code is not hex bytes`
      if (entry["state"] !== undefined && entry["stateDiff"] !== undefined) {
        return `stateOverrides[${address}] sets both state and stateDiff`
      }
      for (const field of ["state", "stateDiff"]) {
        const slots = entry[field]
        if (slots === undefined) continue
        if (!isRecord(slots)) return `stateOverrides[${address}].${field} is not an object`
        for (const [slot, value] of Object.entries(slots)) {
          if (!isBytes32(slot) || !isBytes32(value)) return `stateOverrides[${address}].${field} has a non-32-byte slot or value`
        }
      }
    }
  }

  const prestate = raw["prestate"]
  if (!isRecord(prestate)) return "prestate is not an object"
  for (const [address, account] of Object.entries(prestate)) {
    if (!isAddress(address)) return `prestate address ${address} is not an address`
    if (!isRecord(account)) return `prestate[${address}] is not an object`
    if (account["balance"] !== undefined && !isLooseQuantity(account["balance"])) return `prestate[${address}].balance is not a hex quantity`
    const nonce = account["nonce"]
    if (nonce !== undefined && (typeof nonce !== "number" || !Number.isSafeInteger(nonce) || nonce < 0)) {
      return `prestate[${address}].nonce is not a non-negative safe integer`
    }
    if (account["code"] !== undefined && !isHexBytes(account["code"])) return `prestate[${address}].code is not hex bytes`
    if (account["codeHash"] !== undefined && !isBytes32(account["codeHash"])) return `prestate[${address}].codeHash is not 32 bytes`
    const storage = account["storage"]
    if (storage !== undefined) {
      if (!isRecord(storage)) return `prestate[${address}].storage is not an object`
      for (const [slot, value] of Object.entries(storage)) {
        if (!isBytes32(slot) || !isBytes32(value)) return `prestate[${address}].storage has a non-32-byte slot or value`
      }
    }
  }
  const codes = raw["codes"]
  if (!isRecord(codes)) return "codes is not an object"
  for (const [hash, code] of Object.entries(codes)) {
    if (!isBytes32(hash) || !isHexBytes(code)) return `codes entry ${hash} is not a 32-byte hash of hex bytes`
  }

  const claimed = raw["claimedResult"]
  if (!isRecord(claimed)) return "claimedResult is not an object"
  if (!Array.isArray(claimed["outcomes"])) return "claimedResult.outcomes is not an array"
  return undefined
}

function headerProblem(raw: unknown, where: string): string | undefined {
  if (!isRecord(raw)) return `${where} is not an object`
  if (!isBytes32(raw["hash"]) || (raw["hash"] as string).toLowerCase() === ZERO_BYTES32) {
    return `${where}.hash is not a non-zero 32-byte hash`
  }
  if (!isBytes32(raw["parentHash"])) return `${where}.parentHash is not a 32-byte hash`
  for (const field of ["number", "timestamp", "gasLimit"]) {
    if (!isQuantity(raw[field])) return `${where}.${field} is not a hex quantity`
  }
  if (raw["baseFeePerGas"] !== undefined && !isQuantity(raw["baseFeePerGas"])) return `${where}.baseFeePerGas is not a hex quantity`
  if (!isAddress(raw["coinbase"])) return `${where}.coinbase is not an address`
  return undefined
}

/** Validates an untrusted `/v1/witness` response body. */
export function parseWitnessBundle(raw: unknown): Effect.Effect<TevmCloudWitnessBundle, NodeReadError> {
  const problem = witnessProblem(raw)
  return problem === undefined
    ? Effect.succeed(raw as TevmCloudWitnessBundle)
    : Effect.fail(fail("parseWitnessBundle", problem))
}

// ---------------------------------------------------------------------------
// Closed-world state
// ---------------------------------------------------------------------------

interface WitnessAccount {
  readonly account: WorldAccount
  readonly storage: Map<bigint, bigint>
  /** True when the storage map is the account's whole storage, so absent slots are zero. */
  readonly storageComplete: boolean
}

/**
 * A `WorldStateReader` over the witness alone. `prestate` and `codes` are the only source.
 * State overrides are applied on top with `eth_call` semantics. An account, slot, or block
 * hash the witness does not hold fails with `NodeReadError`. Code is checked against its
 * declared `codeHash`, so a server cannot pair one hash with different code.
 */
export function witnessStateReader(bundle: TevmCloudWitnessBundle): Effect.Effect<WorldStateReader, NodeReadError> {
  return Effect.gen(function* () {
    const problem = witnessProblem(bundle)
    if (problem !== undefined) return yield* Effect.fail(fail("witnessStateReader", problem))

    const codes = new Map<string, HexString>()
    for (const [hash, code] of Object.entries(bundle.codes)) {
      const actual = codeHashOf(code.toLowerCase())
      if (actual !== hash.toLowerCase()) {
        return yield* Effect.fail(fail("witnessStateReader", `codes entry ${hash} hashes to ${actual}`))
      }
      codes.set(actual, code.toLowerCase())
    }

    const accounts = new Map<string, WitnessAccount>()
    for (const [rawAddress, pre] of Object.entries(bundle.prestate)) {
      const address = rawAddress.toLowerCase()
      const declaredHash = pre.codeHash?.toLowerCase()
      const code = pre.code?.toLowerCase() ?? (declaredHash !== undefined ? codes.get(declaredHash) : "0x")
      if (code === undefined) {
        return yield* Effect.fail(
          fail("witnessStateReader", `prestate[${address}] codeHash ${declaredHash} has no code in the witness`),
        )
      }
      if (declaredHash !== undefined && codeHashOf(code) !== declaredHash) {
        return yield* Effect.fail(
          fail("witnessStateReader", `prestate[${address}] code does not match its codeHash ${declaredHash}`),
        )
      }
      const storage = new Map<bigint, bigint>()
      for (const [slot, value] of Object.entries(pre.storage ?? {})) storage.set(BigInt(slot), BigInt(value))
      accounts.set(address, {
        account: { nonce: BigInt(pre.nonce ?? 0), balance: BigInt(pre.balance ?? "0x0"), code },
        storage,
        storageComplete: false,
      })
    }

    for (const [rawAddress, entry] of Object.entries(bundle.stateOverrides ?? {})) {
      const address = rawAddress.toLowerCase()
      const base = accounts.get(address)
      if (base === undefined) {
        return yield* Effect.fail(
          fail("witnessStateReader", `stateOverrides[${address}] targets an account missing from the prestate`),
        )
      }
      const balance = entry.balance !== undefined ? BigInt(entry.balance) : base.account.balance
      if (balance > UINT256_MAX) return yield* Effect.fail(fail("witnessStateReader", `stateOverrides[${address}].balance exceeds 2^256-1`))
      const full = entry.state !== undefined
      const storage = full ? new Map<bigint, bigint>() : new Map(base.storage)
      for (const [slot, value] of Object.entries(entry.state ?? entry.stateDiff ?? {})) {
        storage.set(BigInt(slot), BigInt(value))
      }
      accounts.set(address, {
        account: {
          nonce: entry.nonce !== undefined ? BigInt(entry.nonce) : base.account.nonce,
          balance,
          code: entry.code?.toLowerCase() ?? base.account.code,
        },
        storage,
        storageComplete: full || base.storageComplete,
      })
    }

    const parentNumber = BigInt(bundle.block.number) - 1n
    const parentHash = bundle.block.parentHash.toLowerCase()
    const outside = "closed-world verification reads only the witness and never contacts an upstream node"

    return {
      account: (rawAddress) => {
        const hit = accounts.get(rawAddress.toLowerCase())
        return hit !== undefined
          ? Effect.succeed(hit.account)
          : Effect.fail(fail("witness.account", `account ${rawAddress.toLowerCase()} is not in the witness prestate; ${outside}`))
      },
      storage: (rawAddress, slot) => {
        const address = rawAddress.toLowerCase()
        const hit = accounts.get(address)
        if (hit === undefined) {
          return Effect.fail(fail("witness.storage", `account ${address} is not in the witness prestate; ${outside}`))
        }
        const value = hit.storage.get(slot)
        if (value !== undefined) return Effect.succeed(value)
        if (hit.storageComplete) return Effect.succeed(0n)
        return Effect.fail(
          fail(
            "witness.storage",
            `slot 0x${slot.toString(16).padStart(64, "0")} of ${address} is not in the witness prestate; ${outside}`,
          ),
        )
      },
      blockHash: (number) =>
        number === parentNumber && number >= 0n
          ? Effect.succeed(parentHash)
          : Effect.fail(fail("witness.blockHash", `block hash ${number.toString()} is not in the witness; ${outside}`)),
    } satisfies WorldStateReader
  })
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

function quantity(value: bigint): HexString {
  return `0x${value.toString(16)}`
}

/** Fields of `tx` that disagree with the witnessed call, as a reason, or `undefined`. */
function txMismatch(bundle: TevmCloudWitnessBundle, tx: TransactionRequest): string | undefined {
  const call = bundle.calls[0]!
  const sender = bundle.prestate[call.from.toLowerCase()] ?? bundle.prestate[call.from]
  if (tx.chainId !== bundle.chainId) return `tx chainId ${tx.chainId} is not the witness chainId ${bundle.chainId}`
  if (tx.from.toLowerCase() !== call.from.toLowerCase()) return `tx from ${tx.from} is not the witnessed caller ${call.from}`
  if (tx.to.toLowerCase() !== call.to!.toLowerCase()) return `tx to ${tx.to} is not the witnessed target ${call.to}`
  if (tx.data.toLowerCase() !== (call.data ?? "0x").toLowerCase()) return "tx data is not the witnessed calldata"
  if (tx.valueWei !== BigInt(call.value ?? "0x0")) return `tx value ${tx.valueWei} is not the witnessed value ${call.value ?? "0x0"}`
  if (call.gas !== undefined && tx.gasLimit !== BigInt(call.gas)) {
    return `tx gasLimit ${tx.gasLimit} is not the witnessed gas ${call.gas}`
  }
  if (call.nonce !== undefined && BigInt(tx.nonce) !== BigInt(call.nonce)) {
    return `tx nonce ${tx.nonce} is not the witnessed nonce ${call.nonce}`
  }
  const senderNonce = sender?.nonce ?? 0
  if (sender !== undefined && tx.nonce !== senderNonce) {
    return `tx nonce ${tx.nonce} is not the sender's witnessed account nonce ${senderNonce}`
  }
  return undefined
}

function blockEnv(bundle: TevmCloudWitnessBundle): BlockEnv {
  const block = bundle.block
  const timestamp = BigInt(block.timestamp)
  const rules = replayRulesAt(chainConfigForId(BigInt(bundle.chainId)), timestamp)
  return {
    chainId: BigInt(bundle.chainId),
    number: BigInt(block.number),
    timestamp,
    gasLimit: BigInt(block.gasLimit),
    coinbase: block.coinbase.toLowerCase(),
    // The snapshot has no mixHash. A call that reads PREVRANDAO replays differently and
    // fails the digest check, which is the safe direction.
    prevRandao: ZERO_BYTES32,
    baseFee: BigInt(block.baseFeePerGas ?? "0x0"),
    hardfork: rules.evmFork,
    p256Verify: rules.p256Verify,
    b20: rules.b20 ? rules.b20Version : 0,
  }
}

/**
 * Tevm Cloud's encoding of one call outcome. Logs are grouped by call frame in depth-first
 * order, parent before children, because Tevm Cloud collects them from the callTracer tree.
 * Frames are numbered in that same pre-order, so a stable sort by frame index reproduces it.
 */
function toCloudOutcome(execution: ExecutionResult): TevmCloudCallOutcome {
  const logs = execution.logs
    .map((log, emitted) => ({ log, emitted }))
    .sort((a, b) => a.log.frameIndex - b.log.frameIndex || a.emitted - b.emitted)
    .map(({ log }) => ({ address: log.address, topics: log.topics, data: log.data }))
  return {
    callIndex: 0,
    disposition: execution.status,
    gasUsed: quantity(execution.gasUsed),
    returnData: execution.output,
    logs,
  }
}

/**
 * Replays `bundle.calls[0]` in the `ExecutionEngine` against the witness alone, recomputes
 * the `tevm-cloud:run-result:v1` digest, and mints a `witness_reexecution` receipt for `tx`
 * only when it equals `bundle.resultDigest`. Any difference fails with `NodeReadError`.
 *
 * The receipt is `T1` with `stateOverridden: false`, or `T0` with `stateOverridden: true`
 * when the bundle carries state overrides. A wallet refuses the second kind.
 */
export function verifyWitnessBundle(
  bundle: TevmCloudWitnessBundle,
  options: VerifyWitnessOptions,
): Effect.Effect<WitnessVerification, NodeReadError, ExecutionEngine> {
  const method = "verifyWitnessBundle"
  return Effect.gen(function* () {
    const reader = yield* witnessStateReader(bundle)
    const { tx } = options
    const mismatch = txMismatch(bundle, tx)
    if (mismatch !== undefined) return yield* Effect.fail(fail(method, mismatch))

    const engine = yield* ExecutionEngine
    const execution = yield* engine.execute(
      { from: tx.from, to: tx.to, data: tx.data, value: tx.valueWei, gasLimit: tx.gasLimit, gasPrice: 0n },
      blockEnv(bundle),
      reader,
    )
    const outcome = toCloudOutcome(execution)
    const succeeded = execution.status === "success"
    const localResultDigest = yield* computeTevmCloudResultDigest({
      chainId: bundle.chainId,
      blockHash: bundle.block.hash,
      succeeded,
      totalGasUsed: outcome.gasUsed,
      outcomes: [outcome],
    })
    if (localResultDigest !== bundle.resultDigest.toLowerCase()) {
      return yield* Effect.fail(
        fail(
          method,
          `resultDigest mismatch: Tevm Cloud claimed ${bundle.resultDigest}, local zevm-call.wasm replay computed ${localResultDigest}`,
        ),
      )
    }

    const stateOverridden = Boolean(bundle.stateOverrides && Object.keys(bundle.stateOverrides).length > 0)
    const simulatedAtMs = options.nowMs ?? Date.now()
    const expiresAt = tx.expiresAt ?? simulatedAtMs + WITNESS_RECEIPT_TTL_MS
    const envelope = normalizeTransactionEnvelope(tx, bundle.block.hash, expiresAt)
    const toNodeError = (cause: unknown) => fail(method, errorText(cause))
    const txDigest = yield* Effect.tryPromise({ try: () => computeTxDigest(tx), catch: toNodeError })
    const envelopeDigest = yield* Effect.tryPromise({
      try: () => computeCanonicalEnvelopeDigest(envelope),
      catch: toNodeError,
    })

    const assetDeltas: Array<AssetDelta> = []
    if (succeeded) {
      for (const c of execution.accountChanges) {
        if (c.balanceAfter !== c.balanceBefore) {
          assetDeltas.push({ asset: `ETH:${c.address}`, deltaWei: c.balanceAfter - c.balanceBefore })
        }
      }
    }

    const blockHash = bundle.block.hash.toLowerCase()
    const unsigned: SimulationReceiptUnsigned = {
      receiptId: `tevm-cloud-witness-${bundle.runDigest.slice(2, 18)}-${simulatedAtMs}`,
      txDigest,
      chainId: tx.chainId,
      forkBlockNumber: BigInt(bundle.block.number),
      gasUsed: execution.gasUsed,
      succeeded,
      assetDeltas,
      simulatedAtMs,
      expiresAtMs: Math.min(simulatedAtMs + WITNESS_RECEIPT_TTL_MS, expiresAt),
      expiresAt,
      verifierTag: "zevm-local-fork",
      executionKind: "witness_reexecution",
      trustTier: trustTierFor("witness_reexecution", stateOverridden),
      stateOverridden,
      blockHash,
      simulationBlockHash: blockHash,
      envelopeDigest,
      canonicalEnvelopeDigest: envelopeDigest,
    }
    const attestation = yield* Effect.tryPromise({
      try: () => createSimulationAttestation(unsigned, options.attestationSecret),
      catch: toNodeError,
    })
    return { receipt: { ...unsigned, attestation }, execution, outcome, localResultDigest }
  })
}

export interface FetchWitnessOptions extends VerifyWitnessOptions {
  /** Tevm Cloud base URL, for example `https://api.tevm.sh`. Must be https. */
  readonly endpoint: string
  readonly apiKey: string
  readonly spec: TevmCloudWitnessRequest
  /** Fetch implementation. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch
}

/**
 * Requests a witness from Tevm Cloud `POST /v1/witness`, then verifies it with
 * `verifyWitnessBundle`. The endpoint must pass the outbound URL policy, and a redirect
 * is an error. The network is contacted once, for the bundle; the replay is closed-world.
 */
export function fetchAndVerifyWitness(
  options: FetchWitnessOptions,
): Effect.Effect<WitnessVerification, NodeReadError, ExecutionEngine> {
  const method = "fetchAndVerifyWitness"
  return Effect.gen(function* () {
    const base = yield* Effect.try({
      try: () => assertSafeOutboundUrl(options.endpoint),
      catch: (cause) => fail(method, `refused endpoint: ${errorText(cause)}`),
    })
    const url = `${base.href.replace(/\/+$/, "")}/v1/witness`
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify(options.spec),
    }
    const response = yield* Effect.tryPromise({
      try: () => (options.fetch === undefined ? fetch(url, init) : options.fetch(url, init)),
      catch: (cause) => fail(method, `POST ${url} failed: ${errorText(cause)}`),
    })
    yield* Effect.try({
      try: () => assertNotRedirectResponse(url, response),
      catch: (cause) => fail(method, errorText(cause)),
    })
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) => fail(method, `reading the response body failed: ${errorText(cause)}`),
    })
    if (!response.ok) {
      return yield* Effect.fail(fail(method, `POST ${url} returned HTTP ${response.status}: ${text.slice(0, 512)}`))
    }
    const json = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (cause) => fail(method, `response is not JSON: ${errorText(cause)}`),
    })
    const bundle = yield* parseWitnessBundle(json)
    if (bundle.chainId !== options.spec.chainId) {
      return yield* Effect.fail(
        fail(method, `Tevm Cloud answered for chainId ${bundle.chainId}, requested ${options.spec.chainId}`),
      )
    }
    return yield* verifyWitnessBundle(bundle, options)
  })
}
