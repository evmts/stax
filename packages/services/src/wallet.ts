import { Context, Data, Effect, Layer } from "effect"
import {
  PersonOnlyViolationError,
  SimulationRequiredError,
  type Bytes32,
  type EthAddress,
  type HexString,
  type InvocationTrigger,
} from "@stax/core"

export const SUPPORTED_TX_TYPES = ["eip1559", "eip2930", "eip4844", "eip7702"] as const
export type SupportedTxType = (typeof SUPPORTED_TX_TYPES)[number]

/**
 * How a simulation obtained the state it executed against. Every kind is real EVM execution.
 *
 * - `local_evm`: a local development chain. Its state exists only on this machine.
 * - `local_fork_lazy`: an upstream chain pinned at one block hash, fetched lazily over RPC.
 * - `witness_reexecution`: execution replayed locally over a witness of every account and
 *   slot it read, with the server's result digest matched. The witness is not proven
 *   against the block's state root.
 * - `proven`: execution covered by a validity proof.
 */
export const SIMULATION_EXECUTION_KINDS = [
  "local_evm",
  "witness_reexecution",
  "local_fork_lazy",
  "proven",
] as const
export type SimulationExecutionKind = (typeof SIMULATION_EXECUTION_KINDS)[number]

/**
 * How far a simulation result can be trusted to predict the canonical chain.
 *
 * - `T0`: no claim about the canonical chain. Local development state, or any state override.
 * - `T1`: canonical state at a pinned block hash, as reported by an upstream: lazy RPC reads,
 *   or a witness bundle whose replay reproduced the server's result digest.
 * - `T2`: canonical state verified by proof.
 */
export const SIMULATION_TRUST_TIERS = ["T0", "T1", "T2"] as const
export type SimulationTrustTier = (typeof SIMULATION_TRUST_TIERS)[number]

/**
 * What a wallet signs for.
 *
 * - `canonical`: transactions for a live network. Requires canonical, unmodified state.
 * - `local_dev`: transactions for the local development chain only.
 */
export type SigningScope = "canonical" | "local_dev"

/** The one trust tier each execution kind earns. A state override always drops to `T0`. */
export function trustTierFor(
  executionKind: SimulationExecutionKind,
  stateOverridden: boolean,
): SimulationTrustTier {
  if (stateOverridden || executionKind === "local_evm") return "T0"
  return executionKind === "proven" ? "T2" : "T1"
}

/**
 * Decides whether a receipt may authorize a signature in `scope`. Returns the refusal
 * reason, or `undefined` when the receipt is admissible.
 *
 * A receipt simulated with any state override never authorizes a signature. A `canonical`
 * wallet also refuses local development chain receipts, so a fork, an override, or a
 * non-mainnet simulation cannot produce a mainnet signature.
 */
export function signingRefusalReason(
  receipt: {
    readonly executionKind: unknown
    readonly trustTier: unknown
    readonly stateOverridden: unknown
  },
  scope: SigningScope,
): string | undefined {
  const kind = SIMULATION_EXECUTION_KINDS.find((k) => k === receipt.executionKind)
  if (kind === undefined) {
    return `SimulationReceipt executionKind "${String(receipt.executionKind)}" is not real EVM execution`
  }
  if (typeof receipt.stateOverridden !== "boolean") {
    return "SimulationReceipt does not state whether state overrides were applied"
  }
  if (receipt.trustTier !== trustTierFor(kind, receipt.stateOverridden)) {
    return `SimulationReceipt trustTier "${String(receipt.trustTier)}" does not match executionKind "${kind}"`
  }
  if (receipt.stateOverridden) {
    return "SimulationReceipt was simulated with state overrides; overridden state never authorizes signing"
  }
  if (scope === "canonical" && kind === "local_evm") {
    return "SimulationReceipt comes from a local development chain; it cannot authorize a signature for a live network"
  }
  if (scope === "local_dev" && kind !== "local_evm") {
    return `A local development wallet signs only local_evm receipts, got "${kind}"`
  }
  return undefined
}

export const DEFAULT_MAX_FEE_PER_GAS = 1_000_000_000n
export const DEFAULT_MAX_PRIORITY_FEE_PER_GAS = 100_000_000n

const SUPPORTED_TX_TYPE_SET = new Set<string>(SUPPORTED_TX_TYPES)
const ZERO_BYTES32: Bytes32 = "0x0000000000000000000000000000000000000000000000000000000000000000"
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/
const HEX_ATTESTATION_RE = /^0x[0-9a-fA-F]{64}$/

export class EnvelopeMismatchError extends Data.TaggedError("EnvelopeMismatchError")<{
  readonly expectedDigest: Bytes32
  readonly actualDigest: Bytes32
  readonly reason: string
}> {}

export class UnsupportedTxTypeError extends Data.TaggedError("UnsupportedTxTypeError")<{
  readonly txType: string
  readonly supportedTypes: ReadonlyArray<SupportedTxType>
  readonly reason: string
}> {}

export class OpaqueRawSignRefusedError extends Data.TaggedError("OpaqueRawSignRefusedError")<{
  readonly reason: string
}> {}

export class ApprovalExpiredError extends Data.TaggedError("ApprovalExpiredError")<{
  readonly expiresAt: number
  readonly nowMs: number
  readonly reason: string
}> {}

export type WalletSigningError =
  | SimulationRequiredError
  | PersonOnlyViolationError
  | EnvelopeMismatchError
  | UnsupportedTxTypeError
  | OpaqueRawSignRefusedError
  | ApprovalExpiredError

export interface TransactionRequest {
  readonly chainId: number
  readonly from: EthAddress
  readonly to: EthAddress
  readonly data: HexString
  readonly valueWei: bigint
  readonly nonce: number
  readonly gasLimit: bigint
  readonly txType?: string
  readonly maxFeePerGas?: bigint
  readonly maxPriorityFeePerGas?: bigint
  readonly simulationBlockHash?: Bytes32
  readonly expiresAt?: number
}

/**
 * Full canonical unsigned transaction envelope bound by deterministic SHA-256 digest
 * across ALL 12 fields prior to user approval and broadcast signing.
 */
export interface UnsignedTransactionEnvelope {
  readonly account: EthAddress
  readonly chainId: number
  readonly txType: string
  readonly nonce: number
  readonly to: EthAddress
  readonly value: bigint
  readonly calldata: HexString
  readonly gasLimit: bigint
  readonly maxFeePerGas: bigint
  readonly maxPriorityFeePerGas: bigint
  readonly simulationBlockHash: Bytes32
  readonly expiresAt: number
}

export interface AssetDelta {
  readonly asset: string
  readonly deltaWei: bigint
}

export interface SimulationReceipt {
  readonly receiptId: string
  readonly txDigest: Bytes32
  readonly chainId: number
  readonly forkBlockNumber: bigint
  readonly gasUsed: bigint
  readonly succeeded: boolean
  readonly assetDeltas: ReadonlyArray<AssetDelta>
  readonly simulatedAtMs: number
  readonly expiresAtMs: number
  readonly verifierTag: "zevm-local-fork"
  /** Set by the node from the execution engine result. Never caller supplied. */
  readonly executionKind: SimulationExecutionKind
  readonly trustTier: SimulationTrustTier
  /** True when the simulated state differs from the chain state at `blockHash`. */
  readonly stateOverridden: boolean
  readonly blockHash: Bytes32
  readonly envelopeDigest: Bytes32
  readonly expiresAt: number
  readonly attestation: HexString
  readonly simulationBlockHash?: Bytes32
  readonly canonicalEnvelopeDigest?: Bytes32
}

export type SimulationReceiptUnsigned = Omit<SimulationReceipt, "attestation">

export interface EnvelopeApproval {
  readonly approvalId: string
  readonly canonicalEnvelopeDigest: Bytes32
  readonly approvedBy: EthAddress
  readonly approvedAt: number
  readonly expiresAt: number
  readonly simulationReceiptId: string
  readonly trigger: "user"
}

export interface SignedTransactionResult {
  readonly txDigest: Bytes32
  readonly canonicalEnvelopeDigest: Bytes32
  readonly signature: HexString
  readonly signer: EthAddress
  readonly receiptId: string
  readonly approvalId?: string
}

export interface WalletServiceShape {
  readonly getAccount: () => Effect.Effect<EthAddress>
  readonly approveEnvelope: (params: {
    readonly envelope: UnsignedTransactionEnvelope
    readonly simulation: SimulationReceipt | undefined
    readonly trigger: InvocationTrigger
    readonly nowMs?: number
  }) => Effect.Effect<EnvelopeApproval, WalletSigningError>
  readonly signApprovedEnvelope: (params: {
    readonly envelope: UnsignedTransactionEnvelope
    readonly approval: EnvelopeApproval
    readonly trigger: InvocationTrigger
    readonly nowMs?: number
    readonly simulation?: SimulationReceipt
  }) => Effect.Effect<SignedTransactionResult, WalletSigningError>
  readonly signTransaction: (params: {
    readonly tx: TransactionRequest
    readonly simulation: SimulationReceipt | undefined
    readonly trigger: InvocationTrigger
    readonly nowMs?: number
  }) => Effect.Effect<SignedTransactionResult, WalletSigningError>
  readonly opaqueRawSign: (rawPayloadHex: HexString) => Effect.Effect<never, OpaqueRawSignRefusedError>
}

export class WalletService extends Context.Service<WalletService, WalletServiceShape>()(
  "@stax/services/WalletService",
) {}

const encoder = new TextEncoder()

/**
 * Process-private CSPRNG key for default in-process simulation receipt attestation.
 * Never exported; external code cannot forge attestations without calling the simulator
 * or sharing an explicit host-configured attestation secret.
 */
const PROCESS_ATTESTATION_KEY_BYTES = (() => {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bytes
})()

function toHex(bytes: Uint8Array): HexString {
  let out = "0x"
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const la = a.toLowerCase()
  const lb = b.toLowerCase()
  if (la.length !== lb.length) return false
  let diff = 0
  for (let i = 0; i < la.length; i++) {
    diff |= la.charCodeAt(i) ^ lb.charCodeAt(i)
  }
  return diff === 0
}

export function isSupportedTxType(txType: string): txType is SupportedTxType {
  return SUPPORTED_TX_TYPE_SET.has(txType)
}

function isValidSafeNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isValidSafePositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function isValidNonZeroBytes32(value: unknown): value is Bytes32 {
  return (
    typeof value === "string" &&
    BYTES32_RE.test(value) &&
    value.toLowerCase() !== ZERO_BYTES32
  )
}

function isValidBytes32(value: unknown): value is Bytes32 {
  return typeof value === "string" && BYTES32_RE.test(value)
}

function assertSafeTxNumbers(tx: TransactionRequest): void {
  if (!isValidSafePositiveInt(tx.chainId)) {
    throw new Error(`Invalid transaction chainId: expected safe positive integer, got ${String(tx.chainId)}`)
  }
  if (!isValidSafeNonNegativeInt(tx.nonce)) {
    throw new Error(`Invalid transaction nonce: expected safe non-negative integer, got ${String(tx.nonce)}`)
  }
  if (tx.expiresAt !== undefined && !isValidSafeNonNegativeInt(tx.expiresAt)) {
    throw new Error(`Invalid transaction expiresAt: expected safe non-negative integer, got ${String(tx.expiresAt)}`)
  }
  if (tx.valueWei < 0n || tx.gasLimit < 0n) {
    throw new Error("Transaction valueWei and gasLimit must be non-negative bigints")
  }
  if (
    (tx.maxFeePerGas !== undefined && tx.maxFeePerGas < 0n) ||
    (tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas < 0n)
  ) {
    throw new Error("Transaction fee caps must be non-negative bigints")
  }
}

function assertSafeEnvelopeNumbers(envelope: UnsignedTransactionEnvelope): void {
  if (!isValidSafePositiveInt(envelope.chainId)) {
    throw new Error(`Invalid envelope chainId: expected safe positive integer, got ${String(envelope.chainId)}`)
  }
  if (!isValidSafeNonNegativeInt(envelope.nonce)) {
    throw new Error(`Invalid envelope nonce: expected safe non-negative integer, got ${String(envelope.nonce)}`)
  }
  if (!isValidSafeNonNegativeInt(envelope.expiresAt)) {
    throw new Error(`Invalid envelope expiresAt: expected safe non-negative integer, got ${String(envelope.expiresAt)}`)
  }
  if (
    envelope.value < 0n ||
    envelope.gasLimit < 0n ||
    envelope.maxFeePerGas < 0n ||
    envelope.maxPriorityFeePerGas < 0n
  ) {
    throw new Error("Envelope bigint quantities must be non-negative")
  }
}

export async function computeTxDigest(tx: TransactionRequest): Promise<Bytes32> {
  assertSafeTxNumbers(tx)
  const canonical = JSON.stringify({
    chainId: tx.chainId,
    from: tx.from.toLowerCase(),
    to: tx.to.toLowerCase(),
    data: tx.data.toLowerCase(),
    valueWei: tx.valueWei.toString(),
    nonce: tx.nonce,
    gasLimit: tx.gasLimit.toString(),
  })
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical))
  return toHex(new Uint8Array(digest))
}

/**
 * Computes the deterministic SHA-256 `canonicalEnvelopeDigest` over ALL 12 fields of an
 * unsigned transaction envelope with explicit domain separation and fixed positional encoding.
 */
export async function computeCanonicalEnvelopeDigest(
  envelope: UnsignedTransactionEnvelope,
): Promise<Bytes32> {
  assertSafeEnvelopeNumbers(envelope)
  const canonical = JSON.stringify([
    "stax:unsigned-tx-envelope:v1",
    envelope.account.toLowerCase(),
    envelope.chainId,
    envelope.txType,
    envelope.nonce,
    envelope.to.toLowerCase(),
    envelope.value.toString(10),
    envelope.calldata.toLowerCase(),
    envelope.gasLimit.toString(10),
    envelope.maxFeePerGas.toString(10),
    envelope.maxPriorityFeePerGas.toString(10),
    envelope.simulationBlockHash.toLowerCase(),
    envelope.expiresAt,
  ])
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical))
  return toHex(new Uint8Array(digest))
}

export function envelopeToTransactionRequest(
  envelope: UnsignedTransactionEnvelope,
): TransactionRequest {
  return {
    chainId: envelope.chainId,
    from: envelope.account,
    to: envelope.to,
    data: envelope.calldata,
    valueWei: envelope.value,
    nonce: envelope.nonce,
    gasLimit: envelope.gasLimit,
    txType: envelope.txType,
    maxFeePerGas: envelope.maxFeePerGas,
    maxPriorityFeePerGas: envelope.maxPriorityFeePerGas,
    simulationBlockHash: envelope.simulationBlockHash,
    expiresAt: envelope.expiresAt,
  }
}

export function normalizeTransactionEnvelope(
  tx: TransactionRequest,
  blockHash: Bytes32,
  expiresAt: number,
): UnsignedTransactionEnvelope {
  return {
    account: tx.from,
    chainId: tx.chainId,
    txType: tx.txType ?? "eip1559",
    nonce: tx.nonce,
    to: tx.to,
    value: tx.valueWei,
    calldata: tx.data,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas ?? DEFAULT_MAX_FEE_PER_GAS,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? DEFAULT_MAX_PRIORITY_FEE_PER_GAS,
    simulationBlockHash: tx.simulationBlockHash ?? blockHash,
    expiresAt: tx.expiresAt ?? expiresAt,
  }
}

/**
 * Why `receipt` cannot be attested, or `undefined` when every attested field is well formed.
 * Checks the runtime types the payload encoder dereferences, because receipts arrive from
 * outside the type system. Trust fields are attested as given; `signingRefusalReason`
 * judges them.
 */
function attestationPayloadProblem(receipt: SimulationReceiptUnsigned): string | undefined {
  if (!isValidSafePositiveInt(receipt.chainId)) return `Invalid receipt chainId: ${String(receipt.chainId)}`
  if (!isValidSafeNonNegativeInt(receipt.simulatedAtMs)) {
    return `Invalid receipt simulatedAtMs: ${String(receipt.simulatedAtMs)}`
  }
  if (!isValidSafeNonNegativeInt(receipt.expiresAtMs)) return `Invalid receipt expiresAtMs: ${String(receipt.expiresAtMs)}`
  if (!isValidSafeNonNegativeInt(receipt.expiresAt)) return `Invalid receipt expiresAt: ${String(receipt.expiresAt)}`
  if (typeof receipt.forkBlockNumber !== "bigint" || receipt.forkBlockNumber < 0n) {
    return `Invalid receipt forkBlockNumber: expected a non-negative bigint, got ${String(receipt.forkBlockNumber)}`
  }
  if (typeof receipt.gasUsed !== "bigint" || receipt.gasUsed < 0n) {
    return `Invalid receipt gasUsed: expected a non-negative bigint, got ${String(receipt.gasUsed)}`
  }
  if (!isValidNonZeroBytes32(receipt.blockHash)) return `Invalid receipt blockHash: ${String(receipt.blockHash)}`
  if (!isValidBytes32(receipt.envelopeDigest)) return `Invalid receipt envelopeDigest: ${String(receipt.envelopeDigest)}`
  if (!isValidBytes32(receipt.txDigest)) return `Invalid receipt txDigest: ${String(receipt.txDigest)}`
  if (
    !Array.isArray(receipt.assetDeltas) ||
    !receipt.assetDeltas.every(
      (d) => typeof d === "object" && d !== null && typeof d.asset === "string" && typeof d.deltaWei === "bigint",
    )
  ) {
    return "Invalid receipt assetDeltas: expected an array of { asset: string, deltaWei: bigint }"
  }
  return undefined
}

function canonicalAttestationPayload(receipt: SimulationReceiptUnsigned): string {
  const problem = attestationPayloadProblem(receipt)
  if (problem !== undefined) throw new Error(problem)
  return JSON.stringify([
    "stax:simulation-receipt-attestation:v2",
    receipt.receiptId,
    receipt.verifierTag,
    receipt.executionKind,
    receipt.trustTier,
    receipt.stateOverridden,
    receipt.txDigest.toLowerCase(),
    receipt.chainId,
    receipt.forkBlockNumber.toString(10),
    receipt.blockHash.toLowerCase(),
    receipt.envelopeDigest.toLowerCase(),
    receipt.gasUsed.toString(10),
    receipt.succeeded,
    receipt.simulatedAtMs,
    receipt.expiresAtMs,
    receipt.expiresAt,
    receipt.assetDeltas.map((d) => [d.asset, d.deltaWei.toString(10)]),
  ])
}

async function importAttestationKey(secret?: string): Promise<CryptoKey> {
  const rawBytes = secret !== undefined ? encoder.encode(secret) : PROCESS_ATTESTATION_KEY_BYTES
  return crypto.subtle.importKey(
    "raw",
    rawBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
}

/**
 * Computes a Web Crypto HMAC-SHA256 attestation binding all canonical SimulationReceipt fields.
 */
export async function createSimulationAttestation(
  receipt: SimulationReceiptUnsigned,
  secret?: string,
): Promise<HexString> {
  const payload = canonicalAttestationPayload(receipt)
  const key = await importAttestationKey(secret)
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(payload))
  return toHex(new Uint8Array(mac))
}

/** Outcome of checking a receipt's attestation. `reason` says why a receipt is refused. */
export type SimulationAttestationVerdict =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string }

/**
 * Checks the Web Crypto HMAC-SHA256 attestation over a SimulationReceipt in constant time.
 * A malformed attestation or receipt field is a refusal with its reason, not an exception.
 * A Web Crypto failure rejects the promise; it is never reported as a verdict.
 */
export async function checkSimulationAttestation(
  receipt: SimulationReceipt,
  secret?: string,
): Promise<SimulationAttestationVerdict> {
  if (typeof receipt.attestation !== "string" || !HEX_ATTESTATION_RE.test(receipt.attestation)) {
    return { valid: false, reason: "attestation is not 0x followed by 64 hex characters" }
  }
  const problem = attestationPayloadProblem(receipt)
  if (problem !== undefined) return { valid: false, reason: problem }
  const expected = await createSimulationAttestation(receipt, secret)
  return constantTimeHexEqual(expected, receipt.attestation)
    ? { valid: true }
    : { valid: false, reason: "attestation does not match the receipt fields under this key" }
}

/** `checkSimulationAttestation(receipt, secret).valid`. */
export async function verifySimulationAttestation(
  receipt: SimulationReceipt,
  secret?: string,
): Promise<boolean> {
  return (await checkSimulationAttestation(receipt, secret)).valid
}

interface RecordedApprovalEntry {
  readonly approval: EnvelopeApproval
  readonly simulation: SimulationReceipt
}

/**
 * Isolated in-memory reference WalletService.
 * Keeps secret signing seed completely closed inside closure (never exposed via any method)
 * and enforces:
 *   1. personOnly: rejects trigger === "agent"
 *   2. sender-binding: asserts tx.from / envelope.account === wallet account BEFORE simulation or signing
 *   3. simulation-required: requires real EVM execution admissible for `signingScope`
 *      (see `signingRefusalReason`), non-empty blockHash, non-expired expiresAt,
 *      matching 12-field canonical envelopeDigest, and verified HMAC-SHA256 attestation on EVERY path
 *   4. strict safe-integer validation on all numeric fields (rejects NaN / Infinity / floats / negatives)
 *   5. rejects unknown tx types, expired approvals, ANY single-field mutation, and opaque raw signing
 */
export function makeMemoryWalletService(options: {
  readonly account: EthAddress
  readonly secretSeed?: string
  readonly simulationAttestationSecret?: string
  /** Defaults to `canonical`, which refuses local development and overridden simulations. */
  readonly signingScope?: SigningScope
}): WalletServiceShape {
  const signingScope: SigningScope = options.signingScope ?? "canonical"
  // Secret remains strictly encapsulated inside closure; never serialized or returned.
  const secretKeyMaterial = encoder.encode(options.secretSeed ?? `stax-isolated-seed:${options.account}`)
  const approvedEntries = new Map<string, RecordedApprovalEntry>()
  let approvalSeq = 0

  async function hmacSign(message: string): Promise<HexString> {
    const key = await crypto.subtle.importKey(
      "raw",
      secretKeyMaterial,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    const sigBytes = await crypto.subtle.sign("HMAC", key, encoder.encode(message))
    return toHex(new Uint8Array(sigBytes))
  }

  function validateNow(nowMs?: number): Effect.Effect<number, ApprovalExpiredError> {
    const now = nowMs ?? Date.now()
    if (!isValidSafeNonNegativeInt(now)) {
      return Effect.fail(
        new ApprovalExpiredError({
          expiresAt: 0,
          nowMs: now,
          reason: `Invalid current timestamp nowMs: expected safe non-negative integer, got ${String(now)}`,
        }),
      )
    }
    return Effect.succeed(now)
  }

  function validateSimulation(
    tx: TransactionRequest,
    simulation: SimulationReceipt | undefined,
    now: number,
  ): Effect.Effect<{ readonly receipt: SimulationReceipt; readonly txDigest: Bytes32 }, SimulationRequiredError> {
    return Effect.gen(function* () {
      if (simulation === undefined) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "WalletService requires a verified local ZEVM SimulationReceipt before signing",
          }),
        )
      }
      if (simulation.verifierTag !== "zevm-local-fork") {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt must originate from local ZEVM fork",
          }),
        )
      }
      const refusal = signingRefusalReason(simulation, signingScope)
      if (refusal !== undefined) {
        return yield* Effect.fail(new SimulationRequiredError({ reason: refusal }))
      }
      if (!simulation.succeeded) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "Refusing to sign transaction whose local ZEVM simulation reverted",
          }),
        )
      }
      if (
        !isValidSafePositiveInt(simulation.chainId) ||
        !isValidSafeNonNegativeInt(simulation.simulatedAtMs) ||
        !isValidSafeNonNegativeInt(simulation.expiresAtMs) ||
        !isValidSafeNonNegativeInt(simulation.expiresAt) ||
        simulation.forkBlockNumber < 0n ||
        simulation.gasUsed < 0n
      ) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt contains non-safe-integer or negative numeric fields",
          }),
        )
      }
      if (now > simulation.expiresAtMs || now > simulation.expiresAt) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt has expired; re-simulate on current fork before signing",
          }),
        )
      }
      if (!isValidNonZeroBytes32(simulation.blockHash)) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt is missing a valid non-zero 32-byte blockHash",
          }),
        )
      }
      if (
        simulation.simulationBlockHash !== undefined &&
        simulation.simulationBlockHash.toLowerCase() !== simulation.blockHash.toLowerCase()
      ) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt simulationBlockHash disagrees with blockHash",
          }),
        )
      }
      if (!isValidBytes32(simulation.envelopeDigest)) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt is missing a valid 32-byte canonical envelopeDigest",
          }),
        )
      }
      if (
        simulation.canonicalEnvelopeDigest !== undefined &&
        simulation.canonicalEnvelopeDigest.toLowerCase() !== simulation.envelopeDigest.toLowerCase()
      ) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt canonicalEnvelopeDigest disagrees with envelopeDigest",
          }),
        )
      }
      if (simulation.chainId !== tx.chainId) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: `ChainId mismatch: receipt=${simulation.chainId}, tx=${tx.chainId}`,
          }),
        )
      }

      const attestation = yield* Effect.tryPromise({
        try: () => checkSimulationAttestation(simulation, options.simulationAttestationSecret),
        catch: (err) =>
          new SimulationRequiredError({
            reason: `SimulationReceipt HMAC-SHA256 attestation verification failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
      })
      if (!attestation.valid) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: `SimulationReceipt HMAC-SHA256 attestation verification failed: ${attestation.reason}`,
          }),
        )
      }

      const expectedDigest = yield* Effect.tryPromise({
        try: () => computeTxDigest(tx),
        catch: (err) =>
          new SimulationRequiredError({
            reason: err instanceof Error ? err.message : String(err),
          }),
      })
      if (simulation.txDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
        return yield* Effect.fail(
          new SimulationRequiredError({
            reason: "SimulationReceipt digest does not match transaction payload",
            txHash: expectedDigest,
          }),
        )
      }
      return { receipt: simulation, txDigest: expectedDigest }
    })
  }

  function validateEnvelopeNumerics(
    envelope: UnsignedTransactionEnvelope,
    now: number,
  ): Effect.Effect<void, EnvelopeMismatchError | ApprovalExpiredError> {
    if (!isValidSafeNonNegativeInt(envelope.expiresAt)) {
      return Effect.fail(
        new ApprovalExpiredError({
          expiresAt: envelope.expiresAt,
          nowMs: now,
          reason: `Invalid envelope expiresAt: expected safe non-negative integer, got ${String(envelope.expiresAt)}`,
        }),
      )
    }
    if (!isValidSafePositiveInt(envelope.chainId)) {
      return Effect.fail(
        new EnvelopeMismatchError({
          expectedDigest: ZERO_BYTES32,
          actualDigest: ZERO_BYTES32,
          reason: `Invalid envelope chainId: expected safe positive integer, got ${String(envelope.chainId)}`,
        }),
      )
    }
    if (!isValidSafeNonNegativeInt(envelope.nonce)) {
      return Effect.fail(
        new EnvelopeMismatchError({
          expectedDigest: ZERO_BYTES32,
          actualDigest: ZERO_BYTES32,
          reason: `Invalid envelope nonce: expected safe non-negative integer, got ${String(envelope.nonce)}`,
        }),
      )
    }
    if (
      envelope.value < 0n ||
      envelope.gasLimit < 0n ||
      envelope.maxFeePerGas < 0n ||
      envelope.maxPriorityFeePerGas < 0n
    ) {
      return Effect.fail(
        new EnvelopeMismatchError({
          expectedDigest: ZERO_BYTES32,
          actualDigest: ZERO_BYTES32,
          reason: "Envelope bigint fields must be non-negative",
        }),
      )
    }
    if (!isValidNonZeroBytes32(envelope.simulationBlockHash)) {
      return Effect.fail(
        new EnvelopeMismatchError({
          expectedDigest: ZERO_BYTES32,
          actualDigest: ZERO_BYTES32,
          reason: "Envelope simulationBlockHash must be a valid non-zero 32-byte hex hash",
        }),
      )
    }
    return Effect.void
  }

  return {
    getAccount: () => Effect.succeed(options.account),

    opaqueRawSign: () =>
      Effect.fail(
        new OpaqueRawSignRefusedError({
          reason:
            "Opaque raw signing (eth_sign / arbitrary hash signing) is unconditionally refused; use canonical simulated UnsignedTransactionEnvelope approval",
        }),
      ),

    approveEnvelope: ({ envelope, simulation, trigger, nowMs }) =>
      Effect.gen(function* () {
        if (trigger === "agent") {
          return yield* Effect.fail(
            new PersonOnlyViolationError({ flow: "wallet/approve", trigger }),
          )
        }
        if (!isSupportedTxType(envelope.txType)) {
          return yield* Effect.fail(
            new UnsupportedTxTypeError({
              txType: envelope.txType,
              supportedTypes: SUPPORTED_TX_TYPES,
              reason: `Unsupported transaction type "${envelope.txType}"`,
            }),
          )
        }
        const now = yield* validateNow(nowMs)
        yield* validateEnvelopeNumerics(envelope, now)

        if (now > envelope.expiresAt) {
          return yield* Effect.fail(
            new ApprovalExpiredError({
              expiresAt: envelope.expiresAt,
              nowMs: now,
              reason: "Transaction envelope has already expired",
            }),
          )
        }
        if (envelope.account.toLowerCase() !== options.account.toLowerCase()) {
          const actualDigest = yield* Effect.promise(() => computeCanonicalEnvelopeDigest(envelope))
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: ZERO_BYTES32,
              actualDigest,
              reason: `Envelope account ${envelope.account} does not match wallet account ${options.account}`,
            }),
          )
        }

        const txReq = envelopeToTransactionRequest(envelope)
        const { receipt } = yield* validateSimulation(txReq, simulation, now)
        const canonicalEnvelopeDigest = yield* Effect.promise(() =>
          computeCanonicalEnvelopeDigest(envelope),
        )

        if (receipt.blockHash.toLowerCase() !== envelope.simulationBlockHash.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest: canonicalEnvelopeDigest,
              reason: "Envelope simulationBlockHash does not match SimulationReceipt blockHash",
            }),
          )
        }
        if (receipt.envelopeDigest.toLowerCase() !== canonicalEnvelopeDigest.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest: canonicalEnvelopeDigest,
              reason: "Envelope canonical digest does not match SimulationReceipt envelopeDigest",
            }),
          )
        }

        const approvalId = `appr-${++approvalSeq}-${canonicalEnvelopeDigest.slice(2, 14)}`
        const boundedExpiry = Math.min(envelope.expiresAt, receipt.expiresAtMs, receipt.expiresAt)
        const approval: EnvelopeApproval = {
          approvalId,
          canonicalEnvelopeDigest,
          approvedBy: options.account,
          approvedAt: now,
          expiresAt: boundedExpiry,
          simulationReceiptId: receipt.receiptId,
          trigger: "user",
        }
        approvedEntries.set(approvalId, { approval, simulation: receipt })
        return approval
      }),

    signApprovedEnvelope: ({ envelope, approval, trigger, nowMs, simulation }) =>
      Effect.gen(function* () {
        if (trigger === "agent") {
          return yield* Effect.fail(
            new PersonOnlyViolationError({ flow: "wallet/approve", trigger }),
          )
        }
        if (!isSupportedTxType(envelope.txType)) {
          return yield* Effect.fail(
            new UnsupportedTxTypeError({
              txType: envelope.txType,
              supportedTypes: SUPPORTED_TX_TYPES,
              reason: `Unsupported transaction type "${envelope.txType}"`,
            }),
          )
        }

        const now = yield* validateNow(nowMs)
        yield* validateEnvelopeNumerics(envelope, now)

        if (
          !isValidSafeNonNegativeInt(approval.approvedAt) ||
          !isValidSafeNonNegativeInt(approval.expiresAt)
        ) {
          return yield* Effect.fail(
            new ApprovalExpiredError({
              expiresAt: approval.expiresAt,
              nowMs: now,
              reason: "Approval contains non-safe-integer timestamp fields",
            }),
          )
        }

        const actualDigest = yield* Effect.promise(() => computeCanonicalEnvelopeDigest(envelope))

        const recordedEntry = approvedEntries.get(approval.approvalId)
        if (recordedEntry === undefined) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: approval.canonicalEnvelopeDigest,
              actualDigest,
              reason: `Unknown or unrecorded approval "${approval.approvalId}"`,
            }),
          )
        }
        const recorded = recordedEntry.approval

        if (now > recorded.expiresAt || now > approval.expiresAt || now > envelope.expiresAt) {
          const effectiveExpiry = Math.min(recorded.expiresAt, approval.expiresAt, envelope.expiresAt)
          return yield* Effect.fail(
            new ApprovalExpiredError({
              expiresAt: effectiveExpiry,
              nowMs: now,
              reason: "Approved transaction envelope has expired before broadcast signing",
            }),
          )
        }

        if (
          envelope.account.toLowerCase() !== options.account.toLowerCase() ||
          approval.approvedBy.toLowerCase() !== options.account.toLowerCase()
        ) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: recorded.canonicalEnvelopeDigest,
              actualDigest,
              reason: `Envelope or approval account does not match wallet account ${options.account}`,
            }),
          )
        }

        if (
          recorded.canonicalEnvelopeDigest !== approval.canonicalEnvelopeDigest ||
          recorded.canonicalEnvelopeDigest !== actualDigest
        ) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: recorded.canonicalEnvelopeDigest,
              actualDigest,
              reason: "Broadcast transaction envelope mutated relative to approved canonicalEnvelopeDigest",
            }),
          )
        }

        // Re-verify SimulationReceipt (executionKind, blockHash, expiresAt, envelopeDigest, attestation)
        const receiptToVerify = simulation ?? recordedEntry.simulation
        if (receiptToVerify.receiptId !== recorded.simulationReceiptId) {
          return yield* Effect.fail(
            new SimulationRequiredError({
              reason: `SimulationReceipt receiptId "${receiptToVerify.receiptId}" does not match approved receipt "${recorded.simulationReceiptId}"`,
            }),
          )
        }
        const txReq = envelopeToTransactionRequest(envelope)
        const { receipt, txDigest } = yield* validateSimulation(txReq, receiptToVerify, now)
        if (receipt.blockHash.toLowerCase() !== envelope.simulationBlockHash.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest,
              reason: "Envelope simulationBlockHash does not match SimulationReceipt blockHash",
            }),
          )
        }
        if (receipt.envelopeDigest.toLowerCase() !== actualDigest.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest,
              reason: "Envelope canonical digest does not match SimulationReceipt envelopeDigest",
            }),
          )
        }

        const signature = yield* Effect.promise(() =>
          hmacSign(`${actualDigest}:${recorded.approvalId}:${recorded.simulationReceiptId}`),
        )

        return {
          txDigest,
          canonicalEnvelopeDigest: actualDigest,
          signature,
          signer: options.account,
          receiptId: recorded.simulationReceiptId,
          approvalId: recorded.approvalId,
        }
      }),

    signTransaction: ({ tx, simulation, trigger, nowMs }) =>
      Effect.gen(function* () {
        if (trigger === "agent") {
          return yield* Effect.fail(
            new PersonOnlyViolationError({ flow: "wallet/approve", trigger }),
          )
        }

        // H4: ALWAYS assert tx.from matches wallet account BEFORE simulation verification or signing
        if (tx.from.toLowerCase() !== options.account.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: ZERO_BYTES32,
              actualDigest: ZERO_BYTES32,
              reason: `Transaction sender ${tx.from} does not match wallet account ${options.account}`,
            }),
          )
        }

        const txType = tx.txType ?? "eip1559"
        if (!isSupportedTxType(txType)) {
          return yield* Effect.fail(
            new UnsupportedTxTypeError({
              txType,
              supportedTypes: SUPPORTED_TX_TYPES,
              reason: `Unsupported transaction type "${txType}"`,
            }),
          )
        }

        const now = yield* validateNow(nowMs)

        if (!isValidSafePositiveInt(tx.chainId)) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: ZERO_BYTES32,
              actualDigest: ZERO_BYTES32,
              reason: `Invalid transaction chainId: expected safe positive integer, got ${String(tx.chainId)}`,
            }),
          )
        }
        if (!isValidSafeNonNegativeInt(tx.nonce)) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: ZERO_BYTES32,
              actualDigest: ZERO_BYTES32,
              reason: `Invalid transaction nonce: expected safe non-negative integer, got ${String(tx.nonce)}`,
            }),
          )
        }
        if (tx.expiresAt !== undefined && !isValidSafeNonNegativeInt(tx.expiresAt)) {
          return yield* Effect.fail(
            new ApprovalExpiredError({
              expiresAt: tx.expiresAt,
              nowMs: now,
              reason: `Invalid transaction expiresAt: expected safe non-negative integer, got ${String(tx.expiresAt)}`,
            }),
          )
        }
        if (
          tx.valueWei < 0n ||
          tx.gasLimit < 0n ||
          (tx.maxFeePerGas !== undefined && tx.maxFeePerGas < 0n) ||
          (tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas < 0n)
        ) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: ZERO_BYTES32,
              actualDigest: ZERO_BYTES32,
              reason: "Transaction bigint fields must be non-negative",
            }),
          )
        }

        const { receipt, txDigest } = yield* validateSimulation(tx, simulation, now)

        if (
          tx.simulationBlockHash !== undefined &&
          tx.simulationBlockHash.toLowerCase() !== receipt.blockHash.toLowerCase()
        ) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest: ZERO_BYTES32,
              reason: "Transaction simulationBlockHash does not match SimulationReceipt blockHash",
            }),
          )
        }

        const envelope = normalizeTransactionEnvelope(tx, receipt.blockHash, receipt.expiresAt)
        yield* validateEnvelopeNumerics(envelope, now)

        if (now > envelope.expiresAt) {
          return yield* Effect.fail(
            new ApprovalExpiredError({
              expiresAt: envelope.expiresAt,
              nowMs: now,
              reason: "Transaction envelope has expired",
            }),
          )
        }

        const canonicalEnvelopeDigest = yield* Effect.promise(() =>
          computeCanonicalEnvelopeDigest(envelope),
        )
        if (receipt.envelopeDigest.toLowerCase() !== canonicalEnvelopeDigest.toLowerCase()) {
          return yield* Effect.fail(
            new EnvelopeMismatchError({
              expectedDigest: receipt.envelopeDigest,
              actualDigest: canonicalEnvelopeDigest,
              reason: "Transaction canonicalEnvelopeDigest does not match SimulationReceipt envelopeDigest",
            }),
          )
        }

        const signature = yield* Effect.promise(() =>
          hmacSign(`${canonicalEnvelopeDigest}:${txDigest}:${receipt.receiptId}`),
        )

        return {
          txDigest,
          canonicalEnvelopeDigest,
          signature,
          signer: options.account,
          receiptId: receipt.receiptId,
        }
      }),
  }
}

export const WalletServiceMemory = (
  account: EthAddress,
  simulationAttestationSecret?: string,
  signingScope?: SigningScope,
): Layer.Layer<WalletService> =>
  Layer.succeed(
    WalletService,
    makeMemoryWalletService({
      account,
      ...(simulationAttestationSecret !== undefined ? { simulationAttestationSecret } : {}),
      ...(signingScope !== undefined ? { signingScope } : {}),
    }),
  )
