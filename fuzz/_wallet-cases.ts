// Shared wallet scenario generator for fuzz/wallet.fuzz.test.ts and
// fuzz/lean-oracle.fuzz.test.ts.
//
// A scenario starts from a fully valid envelope and a fully valid, attested
// simulation receipt, then injects named faults. Each fault maps to exactly one
// guard of `makeMemoryWalletService`, so the generator knows, without running
// the wallet, whether the wallet must refuse. The same fault vector is encoded
// for the Lean model in `formal/StaxFormal/Wallet.lean`, which predicts the
// exact typed refusal.
//
// Every session picks one signing scope. A valid receipt is internally consistent
// (its trust tier is the one its execution kind earns) and admissible for that
// scope: `local_evm` for a `local_dev` wallet, a lazy fork, witness or proven
// receipt for a `canonical` wallet.

import { Cause, Effect, Exit } from "effect"
import type { Bytes32, EthAddress, HexString, InvocationTrigger } from "../packages/core/src/index.ts"
import {
  makeMemoryWalletService,
  type WalletServiceShape,
  computeCanonicalEnvelopeDigest,
  computeTxDigest,
  createSimulationAttestation,
  envelopeToTransactionRequest,
  normalizeTransactionEnvelope,
  type EnvelopeApproval,
  type SigningScope,
  type SimulationExecutionKind,
  type SimulationReceipt,
  type SimulationReceiptUnsigned,
  type TransactionRequest,
  type UnsignedTransactionEnvelope,
} from "../packages/services/src/index.ts"
import { HOSTILE_NUMBERS, type Rng } from "./_harness.ts"

export const WALLET_ACCOUNT = "0x1111111111111111111111111111111111111111" as EthAddress
export const OTHER_ACCOUNT = "0x2222222222222222222222222222222222222222" as EthAddress
export const RECIPIENT = "0x3333333333333333333333333333333333333333" as EthAddress
export const WALLET_SECRET_SEED = "fuzz-wallet-secret-seed-do-not-leak-7f3a9c"
export const ATTESTATION_SECRET = "fuzz-attestation-secret-do-not-leak-b81e55"
export const ZERO_HASH = `0x${"00".repeat(32)}` as Bytes32
export const DUMMY_ATTESTATION = `0x${"ab".repeat(32)}` as HexString

export type WalletTag =
  | "personOnly"
  | "unsupportedTxType"
  | "approvalExpired"
  | "envelopeMismatch"
  | "simulationRequired"
  | "opaqueRawSignRefused"

export const ERROR_TAG_TO_WALLET_TAG: Readonly<Record<string, WalletTag>> = {
  PersonOnlyViolationError: "personOnly",
  UnsupportedTxTypeError: "unsupportedTxType",
  ApprovalExpiredError: "approvalExpired",
  EnvelopeMismatchError: "envelopeMismatch",
  SimulationRequiredError: "simulationRequired",
  OpaqueRawSignRefusedError: "opaqueRawSignRefused",
}

export const ENVELOPE_FAULTS = [
  "txType",
  "expiresAtInvalid",
  "chainInvalid",
  "nonceInvalid",
  "amountsInvalid",
  "simBlockHashInvalid",
  "foreignAccount",
  "expired",
] as const
export type EnvelopeFault = (typeof ENVELOPE_FAULTS)[number]

export const RECEIPT_FAULTS = [
  "missing",
  "verifierTag",
  // executionKind is not one of the four real EVM execution kinds (legacy or unknown).
  "unknownExecutionKind",
  // trustTier is not the tier trustTierFor(executionKind, stateOverridden) assigns.
  "tierMismatch",
  // stateOverridden is true, with the honest tier T0.
  "stateOverridden",
  // stateOverridden is not a boolean.
  "overrideUnstated",
  // A local_evm receipt given to a canonical wallet.
  "localEvmUnderCanonical",
  // A lazy fork, witness or proven receipt given to a local_dev wallet.
  "nonLocalUnderLocalDev",
  "reverted",
  "numerics",
  "expiredMs",
  "expired",
  "blockHashInvalid",
  "simBlockHashDisagree",
  "envelopeDigestInvalid",
  "canonicalDisagree",
  "chainIdMismatch",
  "forgedAttestation",
  "txDigestMismatch",
  "blockHashMismatch",
  "envelopeDigestMismatch",
] as const
export type ReceiptFault = (typeof RECEIPT_FAULTS)[number]

export const SIGNING_SCOPES: ReadonlyArray<SigningScope> = ["canonical", "local_dev"]
export const EXECUTION_KINDS: ReadonlyArray<SimulationExecutionKind> = [
  "local_evm",
  "witness_reexecution",
  "local_fork_lazy",
  "proven",
]
/** Values that are not real EVM execution kinds: the retired ones, and junk. */
export const NON_EXECUTION_KINDS: ReadonlyArray<string> = [
  "fork_execution",
  "estimator_only",
  "LOCAL_EVM",
  "",
  "remote_rpc",
]
export const TRUST_TIERS = ["T0", "T1", "T2"] as const

/** Receipt faults that apply to a wallet with `scope`. Each scope-mismatch fault fits one scope. */
export function receiptFaultsFor(scope: SigningScope): ReadonlyArray<ReceiptFault> {
  return RECEIPT_FAULTS.filter((f) =>
    scope === "canonical" ? f !== "nonLocalUnderLocalDev" : f !== "localEvmUnderCanonical",
  )
}

/**
 * Reference for `trustTierFor`, written from the tier table rather than imported, so a change
 * to the production rule shows up as a discrepancy.
 */
export function referenceTier(kind: SimulationExecutionKind, overridden: boolean): "T0" | "T1" | "T2" {
  if (overridden) return "T0"
  if (kind === "local_evm") return "T0"
  if (kind === "proven") return "T2"
  return "T1"
}

/** Reference for `signingRefusalReason(receipt, scope) === undefined`. */
export function referenceAdmissible(
  receipt: { readonly executionKind: unknown; readonly trustTier: unknown; readonly stateOverridden: unknown },
  scope: SigningScope,
): boolean {
  const kind = EXECUTION_KINDS.find((k) => k === receipt.executionKind)
  if (kind === undefined || typeof receipt.stateOverridden !== "boolean") return false
  if (receipt.trustTier !== referenceTier(kind, receipt.stateOverridden)) return false
  if (receipt.stateOverridden) return false
  return scope === "local_dev" ? kind === "local_evm" : kind !== "local_evm"
}

/** An execution kind a wallet with `scope` signs for. */
export function admissibleKind(rng: Rng, scope: SigningScope): SimulationExecutionKind {
  return scope === "local_dev" ? "local_evm" : rng.pick(["local_fork_lazy", "witness_reexecution", "proven"] as const)
}

/** Maps lowercase hex digests to small natural numbers for the Lean model. 0 means invalid. */
export class Interner {
  private readonly ids = new Map<string, number>()

  id(hex: string | undefined): number {
    if (hex === undefined) return 0
    const key = hex.startsWith("case-variant:") ? hex : hex.toLowerCase()
    const hit = this.ids.get(key)
    if (hit !== undefined) return hit
    const next = this.ids.size + 1
    this.ids.set(key, next)
    return next
  }
}

function randomCase(rng: Rng, hex: string): string {
  // Hash comparisons in the wallet are case-insensitive. Exercise that.
  if (!rng.bool(0.25)) return hex
  let out = "0x"
  for (const ch of hex.slice(2)) out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
  return out
}

export function validEnvelope(rng: Rng, now: number): UnsignedTransactionEnvelope {
  return {
    account: WALLET_ACCOUNT,
    chainId: rng.pick([1, 8453, 84532, 10]),
    txType: rng.pick(["eip1559", "eip2930", "eip4844", "eip7702"]),
    nonce: rng.int(0, 1_000_000),
    to: RECIPIENT,
    value: rng.bigint(96),
    calldata: rng.hex(rng.int(0, 68)),
    gasLimit: 21_000n + rng.bigint(20),
    maxFeePerGas: rng.bigint(40),
    maxPriorityFeePerGas: rng.bigint(32),
    simulationBlockHash: nonZeroHash(rng),
    expiresAt: now + rng.int(1_000, 600_000),
  }
}

export function nonZeroHash(rng: Rng): Bytes32 {
  const h = rng.hex(32)
  return (h === ZERO_HASH ? `0x${"11".repeat(32)}` : h) as Bytes32
}

export interface EnvelopeView {
  readonly envelope: UnsignedTransactionEnvelope
  readonly faults: ReadonlySet<EnvelopeFault>
  /** Canonical digest, or undefined when the numeric fields make it uncomputable. */
  readonly digest: Bytes32 | undefined
  readonly txDigest: Bytes32 | undefined
}

/** Apply envelope faults. `now` decides what "expired" means. */
export async function buildEnvelope(
  rng: Rng,
  base: UnsignedTransactionEnvelope,
  faults: ReadonlySet<EnvelopeFault>,
  now: number,
): Promise<EnvelopeView> {
  let e: UnsignedTransactionEnvelope = base
  if (faults.has("txType")) e = { ...e, txType: rng.pick(["legacy", "eip155", "", "EIP1559", "blob"]) }
  if (faults.has("expiresAtInvalid")) e = { ...e, expiresAt: rng.pick(HOSTILE_NUMBERS) }
  else if (faults.has("expired")) e = { ...e, expiresAt: Math.max(0, now - rng.int(1, 5_000)) }
  if (faults.has("chainInvalid")) e = { ...e, chainId: rng.pick([0, ...HOSTILE_NUMBERS]) }
  if (faults.has("nonceInvalid")) e = { ...e, nonce: rng.pick(HOSTILE_NUMBERS) }
  if (faults.has("amountsInvalid")) {
    const field = rng.pick(["value", "gasLimit", "maxFeePerGas", "maxPriorityFeePerGas"] as const)
    e = { ...e, [field]: -1n - rng.bigint(16) }
  }
  if (faults.has("simBlockHashInvalid")) {
    e = { ...e, simulationBlockHash: rng.pick([ZERO_HASH, "0x1234", "", `0x${"zz".repeat(32)}`]) as Bytes32 }
  }
  if (faults.has("foreignAccount")) e = { ...e, account: OTHER_ACCOUNT }
  return { envelope: e, faults, ...(await digestsOf(e)) }
}

export async function digestsOf(
  e: UnsignedTransactionEnvelope,
): Promise<{ readonly digest: Bytes32 | undefined; readonly txDigest: Bytes32 | undefined }> {
  let digest: Bytes32 | undefined
  let txDigest: Bytes32 | undefined
  try {
    digest = await computeCanonicalEnvelopeDigest(e)
  } catch {
    digest = undefined
  }
  try {
    txDigest = await computeTxDigest(envelopeToTransactionRequest(e))
  } catch {
    txDigest = undefined
  }
  return { digest, txDigest }
}

export interface ReceiptView {
  /** undefined models "no receipt supplied". */
  readonly receipt: SimulationReceipt | undefined
  readonly faults: ReadonlySet<ReceiptFault>
}

let receiptSeq = 0

/**
 * Build a receipt for the transaction described by (chainId, txDigest, blockHash,
 * envelopeDigest) and apply receipt faults. Faults that keep the receipt
 * well-formed are attested with the real secret, so only the named guard fails.
 */
export async function buildReceipt(
  rng: Rng,
  target: {
    readonly chainId: number
    readonly txDigest: Bytes32
    readonly blockHash: Bytes32
    readonly envelopeDigest: Bytes32
    readonly expiresAt: number
  },
  faults: ReadonlySet<ReceiptFault>,
  now: number,
  scope: SigningScope,
): Promise<ReceiptView> {
  if (faults.has("missing")) return { receipt: undefined, faults }

  // Execution kind, override flag and tier, in the order signingRefusalReason checks them.
  let executionKind: string = admissibleKind(rng, scope)
  if (faults.has("localEvmUnderCanonical")) executionKind = "local_evm"
  if (faults.has("nonLocalUnderLocalDev")) executionKind = admissibleKind(rng, "canonical")
  if (faults.has("unknownExecutionKind")) executionKind = rng.pick(NON_EXECUTION_KINDS)
  let stateOverridden: unknown = false
  if (faults.has("stateOverridden")) stateOverridden = true
  if (faults.has("overrideUnstated")) stateOverridden = rng.pick(["false", 0, null, "true"])
  const knownKind = EXECUTION_KINDS.find((k) => k === executionKind)
  const honestTier =
    knownKind !== undefined && typeof stateOverridden === "boolean"
      ? referenceTier(knownKind, stateOverridden)
      : rng.pick(TRUST_TIERS)
  let trustTier: string = honestTier
  if (faults.has("tierMismatch")) {
    trustTier = rng.pick(["T0", "T1", "T2", "T3", "t1", ""].filter((t) => t !== honestTier))
  }

  let unsigned: SimulationReceiptUnsigned = {
    receiptId: `sim-${++receiptSeq}-${rng.int(0, 0xffff).toString(16)}`,
    txDigest: randomCase(rng, target.txDigest) as Bytes32,
    chainId: target.chainId,
    forkBlockNumber: rng.bigint(32),
    gasUsed: 21_000n + rng.bigint(18),
    succeeded: true,
    assetDeltas: rng.bool() ? [{ asset: "ETH", deltaWei: -rng.bigint(64) }] : [],
    simulatedAtMs: Math.max(0, now - rng.int(0, 500)),
    expiresAtMs: now + rng.int(500, 400_000),
    verifierTag: "zevm-local-fork",
    executionKind: executionKind as SimulationExecutionKind,
    trustTier: trustTier as SimulationReceiptUnsigned["trustTier"],
    stateOverridden: stateOverridden as boolean,
    blockHash: randomCase(rng, target.blockHash) as Bytes32,
    envelopeDigest: randomCase(rng, target.envelopeDigest) as Bytes32,
    expiresAt: target.expiresAt,
  }

  if (faults.has("verifierTag")) {
    unsigned = { ...unsigned, verifierTag: "remote-rpc" as unknown as "zevm-local-fork" }
  }
  if (faults.has("reverted")) unsigned = { ...unsigned, succeeded: false }
  if (faults.has("expiredMs")) unsigned = { ...unsigned, expiresAtMs: Math.max(0, now - rng.int(1, 5_000)) }
  if (faults.has("expired")) unsigned = { ...unsigned, expiresAt: Math.max(0, now - rng.int(1, 5_000)) }
  if (faults.has("chainIdMismatch")) unsigned = { ...unsigned, chainId: unsigned.chainId + rng.int(1, 9) }
  if (faults.has("txDigestMismatch")) unsigned = { ...unsigned, txDigest: nonZeroHash(rng) }
  if (faults.has("blockHashMismatch")) unsigned = { ...unsigned, blockHash: nonZeroHash(rng) }
  if (faults.has("envelopeDigestMismatch")) unsigned = { ...unsigned, envelopeDigest: nonZeroHash(rng) }
  if (faults.has("simBlockHashDisagree")) unsigned = { ...unsigned, simulationBlockHash: nonZeroHash(rng) }
  else if (rng.bool(0.3)) unsigned = { ...unsigned, simulationBlockHash: unsigned.blockHash }
  if (faults.has("canonicalDisagree")) unsigned = { ...unsigned, canonicalEnvelopeDigest: nonZeroHash(rng) }
  else if (rng.bool(0.3)) unsigned = { ...unsigned, canonicalEnvelopeDigest: unsigned.envelopeDigest }

  // Faults below make the attestation payload itself uncomputable.
  if (faults.has("numerics")) {
    const choice = rng.int(0, 4)
    if (choice === 0) unsigned = { ...unsigned, chainId: rng.pick([0, ...HOSTILE_NUMBERS]) }
    else if (choice === 1) unsigned = { ...unsigned, simulatedAtMs: rng.pick(HOSTILE_NUMBERS) }
    else if (choice === 2) unsigned = { ...unsigned, expiresAtMs: rng.pick(HOSTILE_NUMBERS.filter((n) => !(n > now))) }
    else if (choice === 3) unsigned = { ...unsigned, gasUsed: -1n }
    else unsigned = { ...unsigned, forkBlockNumber: -5n }
  }
  if (faults.has("blockHashInvalid")) {
    unsigned = { ...unsigned, blockHash: rng.pick([ZERO_HASH, "0xabc", ""]) as Bytes32 }
  }
  if (faults.has("envelopeDigestInvalid")) {
    unsigned = { ...unsigned, envelopeDigest: rng.pick(["0x12", "", `0x${"gg".repeat(32)}`]) as Bytes32 }
  }

  let attestation: HexString
  try {
    attestation = await createSimulationAttestation(unsigned, ATTESTATION_SECRET)
  } catch {
    attestation = DUMMY_ATTESTATION
  }

  let receipt: SimulationReceipt = { ...unsigned, attestation }
  if (faults.has("forgedAttestation")) {
    const mode = rng.int(0, 3)
    if (mode === 0) {
      let wrongKey: HexString
      try {
        wrongKey = await createSimulationAttestation(unsigned, "not-the-host-secret")
      } catch {
        wrongKey = DUMMY_ATTESTATION
      }
      receipt = { ...receipt, attestation: wrongKey }
    } else if (mode === 1) {
      const flipped = attestation.slice(0, 10) + (attestation[10] === "0" ? "1" : "0") + attestation.slice(11)
      receipt = { ...receipt, attestation: flipped }
    } else if (mode === 2) {
      // Attest an honest receipt, then raise gasUsed after the fact.
      receipt = { ...receipt, gasUsed: receipt.gasUsed + 1n }
    } else {
      receipt = { ...receipt, attestation: rng.pick(["0x", "", "0xnothex", DUMMY_ATTESTATION]) }
    }
  }
  return { receipt, faults }
}

export function pickFaults<T extends string>(rng: Rng, all: ReadonlyArray<T>, probAny: number): Set<T> {
  const out = new Set<T>()
  if (!rng.bool(probAny)) return out
  out.add(rng.pick(all))
  while (rng.bool(0.25)) out.add(rng.pick(all))
  return out
}

// ---------------------------------------------------------------------------
// Lean oracle encoding (formal/Main.lean `wallet` domain)
// ---------------------------------------------------------------------------

const b = (v: boolean): string => (v ? "1" : "0")
const nat = (n: number): string => String(Number.isSafeInteger(n) && n >= 0 ? n : 0)

function isSafeNonNeg(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

function validNonZeroHash(h: unknown): h is string {
  return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) && h.toLowerCase() !== ZERO_HASH
}

function validHash(h: unknown): h is string {
  return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h)
}

const SUPPORTED = new Set(["eip1559", "eip2930", "eip4844", "eip7702"])

export function accountId(addr: string): number {
  return addr.toLowerCase() === WALLET_ACCOUNT.toLowerCase() ? 1 : 2
}

/** account,chainId,txTypeSupported,expiresAtValid,chainNonceValid,amountsValid,expiresAt,simBlockHash,digest,txDigest */
export function encodeEnvelope(view: EnvelopeView, ids: Interner): string {
  const e = view.envelope
  const chainNonceValid = isSafeNonNeg(e.chainId) && e.chainId > 0 && isSafeNonNeg(e.nonce)
  const amountsValid = e.value >= 0n && e.gasLimit >= 0n && e.maxFeePerGas >= 0n && e.maxPriorityFeePerGas >= 0n
  return [
    accountId(e.account),
    nat(e.chainId),
    b(SUPPORTED.has(e.txType)),
    b(isSafeNonNeg(e.expiresAt)),
    b(chainNonceValid),
    b(amountsValid),
    nat(e.expiresAt),
    validNonZeroHash(e.simulationBlockHash) ? ids.id(e.simulationBlockHash) : 0,
    ids.id(view.digest),
    ids.id(view.txDigest),
  ].join(",")
}

/**
 * receiptId,verifierOk,executionKind,trustTier,stateOverridden,succeeded,numericsValid,expiresAtMs,
 * expiresAt,blockHash,simBlockHashAgrees,envelopeDigestValid,canonicalAgrees,envelopeDigest,chainId,
 * attestationOk,txDigest
 *
 * A kind, tier or override flag outside its TypeScript union is sent as `other`, which the oracle
 * parses to `none`.
 *
 * `attestationOk` comes from the generator's knowledge of how the receipt was built, never from
 * the wallet's own verifier.
 */
export function encodeReceipt(view: ReceiptView, ids: Interner): string {
  const r = view.receipt
  if (r === undefined) return "none"
  const numericsValid =
    isSafeNonNeg(r.chainId) &&
    r.chainId > 0 &&
    isSafeNonNeg(r.simulatedAtMs) &&
    isSafeNonNeg(r.expiresAtMs) &&
    isSafeNonNeg(r.expiresAt) &&
    r.forkBlockNumber >= 0n &&
    r.gasUsed >= 0n
  const blockHashValid = validNonZeroHash(r.blockHash)
  const envelopeDigestValid = validHash(r.envelopeDigest)
  const attestable = numericsValid && blockHashValid && envelopeDigestValid && validHash(r.txDigest)
  const attestationOk = attestable && !view.faults.has("forgedAttestation")
  return [
    ids.id(`receipt:${r.receiptId}`),
    b(r.verifierTag === "zevm-local-fork"),
    EXECUTION_KINDS.find((k) => k === r.executionKind) ?? "other",
    TRUST_TIERS.find((t) => t === r.trustTier) ?? "other",
    r.stateOverridden === true ? "1" : r.stateOverridden === false ? "0" : "other",
    b(r.succeeded),
    b(numericsValid),
    nat(r.expiresAtMs),
    nat(r.expiresAt),
    blockHashValid ? ids.id(r.blockHash) : 0,
    b(r.simulationBlockHash === undefined || r.simulationBlockHash.toLowerCase() === String(r.blockHash).toLowerCase()),
    b(envelopeDigestValid),
    b(
      r.canonicalEnvelopeDigest === undefined ||
        r.canonicalEnvelopeDigest.toLowerCase() === String(r.envelopeDigest).toLowerCase(),
    ),
    envelopeDigestValid ? ids.id(r.envelopeDigest) : 0,
    nat(r.chainId),
    b(attestationOk),
    ids.id(r.txDigest),
  ].join(",")
}

/** approvalId,digest,approvedBy,timestampsValid,expiresAt */
export function encodeClaim(claim: EnvelopeApproval, approvalNat: number, ids: Interner): string {
  return [
    approvalNat,
    // The wallet compares the claimed digest case-sensitively against its own lowercase digest.
    // A claim that differs only by letter case must therefore intern to a different number.
    claim.canonicalEnvelopeDigest === claim.canonicalEnvelopeDigest.toLowerCase()
      ? ids.id(claim.canonicalEnvelopeDigest)
      : ids.id(`case-variant:${claim.canonicalEnvelopeDigest}`),
    accountId(claim.approvedBy),
    b(isSafeNonNeg(claim.approvedAt) && isSafeNonNeg(claim.expiresAt)),
    nat(claim.expiresAt),
  ].join(",")
}

export interface DirectView {
  readonly tx: TransactionRequest
  /** Digest of the envelope the wallet normalizes from this tx and the receipt it is given. */
  readonly digest: Bytes32 | undefined
  readonly txDigest: Bytes32 | undefined
}

export async function directViewOf(tx: TransactionRequest, receipt: SimulationReceipt | undefined): Promise<DirectView> {
  let txDigest: Bytes32 | undefined
  try {
    txDigest = await computeTxDigest(tx)
  } catch {
    txDigest = undefined
  }
  let digest: Bytes32 | undefined
  if (receipt !== undefined) {
    try {
      digest = await computeCanonicalEnvelopeDigest(
        normalizeTransactionEnvelope(tx, receipt.blockHash, receipt.expiresAt),
      )
    } catch {
      digest = undefined
    }
  }
  return { tx, digest, txDigest }
}

/** fromAccount,chainId,txTypeSupported,chainNonceValid,expiresAtValid,amountsValid,expiresAt|none,simBlockHash|none,digest,txDigest */
export function encodeTx(view: DirectView, ids: Interner): string {
  const tx = view.tx
  const amountsValid =
    tx.valueWei >= 0n &&
    tx.gasLimit >= 0n &&
    (tx.maxFeePerGas === undefined || tx.maxFeePerGas >= 0n) &&
    (tx.maxPriorityFeePerGas === undefined || tx.maxPriorityFeePerGas >= 0n)
  return [
    accountId(tx.from),
    nat(tx.chainId),
    b(SUPPORTED.has(tx.txType ?? "eip1559")),
    b(isSafeNonNeg(tx.chainId) && tx.chainId > 0 && isSafeNonNeg(tx.nonce)),
    b(tx.expiresAt === undefined || isSafeNonNeg(tx.expiresAt)),
    b(amountsValid),
    tx.expiresAt === undefined ? "none" : nat(tx.expiresAt),
    tx.simulationBlockHash === undefined ? "none" : ids.id(tx.simulationBlockHash),
    ids.id(view.digest),
    ids.id(view.txDigest),
  ].join(",")
}

// ---------------------------------------------------------------------------
// Stateful session driver
// ---------------------------------------------------------------------------

export interface WalletStep {
  readonly kind: "approve" | "sign" | "direct" | "raw"
  /** One line for the `stax-oracle` wallet domain. */
  readonly command: string
  /** The TypeScript outcome rendered exactly as the Lean oracle prints its own. */
  readonly outcome: string
  readonly accepted: boolean
  /** Generator knowledge: at least one fault was injected, so the wallet must refuse. */
  readonly mustRefuse: boolean
  readonly trigger: InvocationTrigger
  readonly faults: ReadonlyArray<string>
  /** Everything the wallet returned or failed with, serialized, for secret-leak checks. */
  readonly transcript: string
  readonly signature: string | undefined
  readonly signedDigest: string | undefined
}

interface ApprovalRecord {
  readonly approval: EnvelopeApproval
  readonly envelope: UnsignedTransactionEnvelope
  readonly receiptView: ReceiptView
  readonly seq: number
}

function seqOf(approvalId: string): number {
  const m = /^appr-(\d+)-/.exec(approvalId)
  return m ? Number(m[1]) : 999_999
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? `${v}n` : v)) ?? String(value)
}

interface Settled<T> {
  readonly ok: T | undefined
  readonly tag: WalletTag | undefined
  readonly transcript: string
}

async function settle<T, E>(effect: Effect.Effect<T, E>): Promise<Settled<T>> {
  const exit = await Effect.runPromiseExit(effect)
  if (Exit.isSuccess(exit)) {
    return { ok: exit.value, tag: undefined, transcript: serialize(exit.value) }
  }
  const err = Cause.squash(exit.cause) as { readonly _tag?: unknown; readonly message?: unknown }
  const tag = typeof err._tag === "string" ? ERROR_TAG_TO_WALLET_TAG[err._tag] : undefined
  if (tag === undefined) {
    // An untyped failure is a defect: the wallet must always refuse with a typed error.
    throw new Error(`wallet failed with an untyped defect: ${String(err.message ?? err)}`)
  }
  return { ok: undefined, tag, transcript: `${serialize(err)} ${String(err.message ?? "")}` }
}

const SIGN_FAULTS = [
  "unknownApproval",
  "claimDigest",
  "claimDigestCase",
  "claimApprovedBy",
  "claimTimestamps",
  "claimExpiryPast",
  "late",
  "mutateField",
  "otherReceiptId",
  "tamperedReceipt",
] as const
type SignFault = (typeof SIGN_FAULTS)[number]

const TX_FAULTS = [
  "from",
  "txType",
  "chainInvalid",
  "nonceInvalid",
  "expiresAtInvalid",
  "amountsInvalid",
  "simBlockHashMismatch",
  "expired",
] as const
type TxFault = (typeof TX_FAULTS)[number]

/** Change exactly one of the 12 canonical envelope fields to a different, well-formed value. */
function mutateOneField(rng: Rng, e: UnsignedTransactionEnvelope): UnsignedTransactionEnvelope {
  switch (rng.int(0, 10)) {
    case 0:
      return { ...e, chainId: e.chainId + 1 }
    case 1:
      return { ...e, txType: e.txType === "eip1559" ? "eip2930" : "eip1559" }
    case 2:
      return { ...e, nonce: e.nonce + 1 }
    case 3:
      return { ...e, to: OTHER_ACCOUNT }
    case 4:
      return { ...e, value: e.value + 1n }
    case 5:
      return { ...e, calldata: `${e.calldata}00` }
    case 6:
      return { ...e, gasLimit: e.gasLimit + 1n }
    case 7:
      return { ...e, maxFeePerGas: e.maxFeePerGas + 1n }
    case 8:
      return { ...e, maxPriorityFeePerGas: e.maxPriorityFeePerGas + 1n }
    case 9:
      return { ...e, simulationBlockHash: nonZeroHash(rng) }
    default:
      return { ...e, expiresAt: e.expiresAt + 1 }
  }
}

export class WalletSession {
  readonly wallet: WalletServiceShape
  readonly ids = new Interner()
  private readonly records: Array<ApprovalRecord> = []
  private clock: number

  readonly scope: SigningScope
  private readonly receiptFaults: ReadonlyArray<ReceiptFault>

  constructor(private readonly rng: Rng) {
    this.scope = rng.pick(SIGNING_SCOPES)
    this.receiptFaults = receiptFaultsFor(this.scope)
    this.wallet = makeMemoryWalletService({
      account: WALLET_ACCOUNT,
      secretSeed: WALLET_SECRET_SEED,
      simulationAttestationSecret: ATTESTATION_SECRET,
      signingScope: this.scope,
    })
    this.clock = 1_700_000_000_000 + rng.int(0, 1_000_000)
  }

  get approvalCount(): number {
    return this.records.length
  }

  /** The Lean line that resets the oracle's wallet to this session's fresh state. */
  resetCommand(): string {
    return `wallet\treset\t1\t${this.scope}`
  }

  private trigger(): InvocationTrigger {
    return this.rng.bool(0.08) ? "agent" : "user"
  }

  private nowChoice(now: number): { readonly nowMs: number; readonly valid: boolean } {
    if (this.rng.bool(0.04)) return { nowMs: this.rng.pick(HOSTILE_NUMBERS), valid: false }
    return { nowMs: now, valid: true }
  }

  async step(): Promise<WalletStep> {
    const roll = this.rng.int(0, 99)
    if (roll < 3) return this.raw()
    if (roll < 45 || this.records.length === 0) return this.approve()
    if (roll < 82) return this.sign()
    return this.direct()
  }

  private async raw(): Promise<WalletStep> {
    const payload = this.rng.hex(this.rng.int(0, 64))
    const res = await settle(this.wallet.opaqueRawSign(payload))
    return {
      kind: "raw",
      command: `wallet\traw\t${this.rng.int(0, 9)}`,
      outcome: res.tag === undefined ? "ok" : `err:${res.tag}`,
      accepted: res.tag === undefined,
      mustRefuse: true,
      trigger: "user",
      faults: ["opaqueRawSign"],
      transcript: res.transcript,
      signature: undefined,
      signedDigest: undefined,
    }
  }

  private async approve(): Promise<WalletStep> {
    const rng = this.rng
    this.clock += rng.int(0, 2_000)
    const now = this.clock
    const trigger = this.trigger()
    const clock = this.nowChoice(now)
    const envFaults = pickFaults(rng, ENVELOPE_FAULTS, 0.3)
    const rcptFaults = pickFaults(rng, this.receiptFaults, 0.35)

    const envView = await buildEnvelope(rng, validEnvelope(rng, now), envFaults, now)
    const e = envView.envelope
    const receiptView = await buildReceipt(
      rng,
      {
        chainId: Number.isSafeInteger(e.chainId) && e.chainId > 0 ? e.chainId : 8453,
        txDigest: envView.txDigest ?? nonZeroHash(rng),
        blockHash: /^0x[0-9a-fA-F]{64}$/.test(e.simulationBlockHash) && e.simulationBlockHash !== ZERO_HASH
          ? e.simulationBlockHash
          : nonZeroHash(rng),
        envelopeDigest: envView.digest ?? nonZeroHash(rng),
        expiresAt: now + rng.int(500, 500_000),
      },
      rcptFaults,
      now,
      this.scope,
    )

    const res = await settle(
      this.wallet.approveEnvelope({
        envelope: e,
        simulation: receiptView.receipt,
        trigger,
        nowMs: clock.nowMs,
      }),
    )

    let outcome: string
    if (res.ok !== undefined) {
      const seq = seqOf(res.ok.approvalId)
      this.records.push({ approval: res.ok, envelope: e, receiptView, seq })
      outcome = `ok\t${seq}\t${res.ok.expiresAt}\t${this.records.length}`
    } else {
      outcome = `err:${res.tag}`
    }
    return {
      kind: "approve",
      command: [
        "wallet",
        "approve",
        trigger,
        clock.valid ? "1" : "0",
        clock.valid ? String(now) : "0",
        encodeEnvelope(envView, this.ids),
        encodeReceipt(receiptView, this.ids),
      ].join("\t"),
      outcome,
      accepted: res.ok !== undefined,
      mustRefuse: trigger === "agent" || !clock.valid || envFaults.size > 0 || rcptFaults.size > 0,
      trigger,
      faults: [...envFaults, ...[...rcptFaults].map((f) => `receipt.${f}`), ...(clock.valid ? [] : ["now"])],
      transcript: res.transcript,
      signature: undefined,
      signedDigest: undefined,
    }
  }

  private async sign(): Promise<WalletStep> {
    const rng = this.rng
    const rec = rng.pick(this.records)
    const trigger = this.trigger()
    const signFaults = pickFaults<SignFault>(rng, SIGN_FAULTS, 0.4)
    const envFaults = pickFaults(rng, ENVELOPE_FAULTS, 0.12)

    const window = Math.max(0, rec.approval.expiresAt - rec.approval.approvedAt)
    let now = rec.approval.approvedAt + rng.int(0, Math.min(window, 0x7fff_ffff))
    if (signFaults.has("late")) now = rec.approval.expiresAt + rng.int(1, 100_000)
    const clock = this.nowChoice(now)

    let base = rec.envelope
    if (signFaults.has("mutateField")) base = mutateOneField(rng, base)
    const envView = await buildEnvelope(rng, base, envFaults, now)

    let claim: EnvelopeApproval = rec.approval
    // A caller may always claim a later expiry. It must never help.
    if (rng.bool(0.3)) claim = { ...claim, expiresAt: claim.expiresAt + rng.int(1, 10_000_000) }
    if (signFaults.has("unknownApproval")) claim = { ...claim, approvalId: `appr-999999-${rng.hex(6).slice(2)}` }
    if (signFaults.has("claimDigest")) claim = { ...claim, canonicalEnvelopeDigest: nonZeroHash(rng) }
    if (signFaults.has("claimDigestCase")) {
      const upper = `0x${claim.canonicalEnvelopeDigest.slice(2).toUpperCase()}` as Bytes32
      // A digest without hex letters has no case variant. Fall back to a different digest.
      claim = { ...claim, canonicalEnvelopeDigest: upper === claim.canonicalEnvelopeDigest ? nonZeroHash(rng) : upper }
    }
    if (signFaults.has("claimApprovedBy")) claim = { ...claim, approvedBy: OTHER_ACCOUNT }
    if (signFaults.has("claimTimestamps")) {
      claim = rng.bool()
        ? { ...claim, approvedAt: rng.pick(HOSTILE_NUMBERS) }
        : { ...claim, expiresAt: rng.pick(HOSTILE_NUMBERS) }
    }
    if (signFaults.has("claimExpiryPast") && !signFaults.has("claimTimestamps")) {
      claim = { ...claim, expiresAt: Math.max(0, now - rng.int(1, 1_000)) }
    }

    let supplied: ReceiptView | undefined
    if (signFaults.has("otherReceiptId") && envView.digest !== undefined && envView.txDigest !== undefined) {
      supplied = await buildReceipt(
        rng,
        {
          chainId: envView.envelope.chainId,
          txDigest: envView.txDigest,
          blockHash: envView.envelope.simulationBlockHash,
          envelopeDigest: envView.digest,
          expiresAt: now + 100_000,
        },
        new Set(),
        now,
        this.scope,
      )
    } else if (signFaults.has("otherReceiptId")) {
      signFaults.delete("otherReceiptId")
    }
    if (signFaults.has("tamperedReceipt") && supplied === undefined && rec.receiptView.receipt !== undefined) {
      const honest = rec.receiptView.receipt
      const mode = rng.int(0, 2)
      // Raising gas, flipping the outcome, or upgrading the trust claim all break the attestation.
      const tampered: SimulationReceipt =
        mode === 0
          ? { ...honest, gasUsed: honest.gasUsed + 1n }
          : mode === 1
            ? { ...honest, succeeded: false }
            : this.scope === "local_dev"
              ? { ...honest, executionKind: "local_evm", trustTier: "T0", stateOverridden: !honest.stateOverridden }
              : {
                  ...honest,
                  executionKind: honest.executionKind === "proven" ? "witness_reexecution" : "proven",
                  trustTier: honest.executionKind === "proven" ? "T1" : "T2",
                }
      supplied = { receipt: tampered, faults: new Set<ReceiptFault>(["forgedAttestation"]) }
    } else if (signFaults.has("tamperedReceipt")) {
      signFaults.delete("tamperedReceipt")
    }
    if (supplied === undefined && rng.bool(0.3)) supplied = rec.receiptView

    const res = await settle(
      this.wallet.signApprovedEnvelope({
        envelope: envView.envelope,
        approval: claim,
        trigger,
        nowMs: clock.nowMs,
        ...(supplied?.receipt !== undefined ? { simulation: supplied.receipt } : {}),
      }),
    )

    const outcome =
      res.ok !== undefined
        ? `ok\t${seqOf(res.ok.approvalId ?? "")}\t${this.ids.id(`receipt:${res.ok.receiptId}`)}\t${this.ids.id(res.ok.canonicalEnvelopeDigest)}`
        : `err:${res.tag}`
    return {
      kind: "sign",
      command: [
        "wallet",
        "sign",
        trigger,
        clock.valid ? "1" : "0",
        clock.valid ? String(now) : "0",
        encodeEnvelope(envView, this.ids),
        encodeClaim(claim, seqOf(claim.approvalId), this.ids),
        supplied === undefined ? "none" : encodeReceipt(supplied, this.ids),
      ].join("\t"),
      outcome,
      accepted: res.ok !== undefined,
      mustRefuse: trigger === "agent" || !clock.valid || signFaults.size > 0 || envFaults.size > 0,
      trigger,
      faults: [...signFaults, ...envFaults, ...(clock.valid ? [] : ["now"])],
      transcript: res.transcript,
      signature: res.ok?.signature,
      signedDigest: res.ok?.canonicalEnvelopeDigest,
    }
  }

  private async direct(): Promise<WalletStep> {
    const rng = this.rng
    this.clock += rng.int(0, 2_000)
    const now = this.clock
    const trigger = this.trigger()
    const clock = this.nowChoice(now)
    const txFaults = pickFaults<TxFault>(rng, TX_FAULTS, 0.3)
    const rcptFaults = pickFaults(rng, this.receiptFaults, 0.3)

    const env = validEnvelope(rng, now)
    let tx: TransactionRequest = {
      chainId: env.chainId,
      from: env.account,
      to: env.to,
      data: env.calldata,
      valueWei: env.value,
      nonce: env.nonce,
      gasLimit: env.gasLimit,
      ...(rng.bool(0.7) ? { txType: env.txType } : {}),
      ...(rng.bool(0.6) ? { maxFeePerGas: env.maxFeePerGas } : {}),
      ...(rng.bool(0.6) ? { maxPriorityFeePerGas: env.maxPriorityFeePerGas } : {}),
      ...(rng.bool(0.5) ? { simulationBlockHash: env.simulationBlockHash } : {}),
      ...(rng.bool(0.5) ? { expiresAt: env.expiresAt } : {}),
    }
    const receiptBlockHash = tx.simulationBlockHash ?? nonZeroHash(rng)
    const receiptExpiresAt = now + rng.int(500, 500_000)

    if (txFaults.has("from")) tx = { ...tx, from: OTHER_ACCOUNT }
    if (txFaults.has("txType")) tx = { ...tx, txType: rng.pick(["legacy", "", "EIP1559"]) }
    if (txFaults.has("chainInvalid")) tx = { ...tx, chainId: rng.pick([0, ...HOSTILE_NUMBERS]) }
    if (txFaults.has("nonceInvalid")) tx = { ...tx, nonce: rng.pick(HOSTILE_NUMBERS) }
    if (txFaults.has("expiresAtInvalid")) tx = { ...tx, expiresAt: rng.pick(HOSTILE_NUMBERS) }
    else if (txFaults.has("expired")) tx = { ...tx, expiresAt: Math.max(0, now - rng.int(1, 5_000)) }
    if (txFaults.has("amountsInvalid")) {
      tx = rng.bool() ? { ...tx, valueWei: -1n } : { ...tx, maxFeePerGas: -7n }
    }
    if (txFaults.has("simBlockHashMismatch")) {
      tx = { ...tx, simulationBlockHash: rng.pick([nonZeroHash(rng), "0xdead" as Bytes32]) }
    }

    let txDigest: Bytes32
    let envelopeDigest: Bytes32
    try {
      txDigest = await computeTxDigest(tx)
    } catch {
      txDigest = nonZeroHash(rng)
    }
    try {
      envelopeDigest = await computeCanonicalEnvelopeDigest(
        normalizeTransactionEnvelope(tx, receiptBlockHash, receiptExpiresAt),
      )
    } catch {
      envelopeDigest = nonZeroHash(rng)
    }
    const receiptView = await buildReceipt(
      rng,
      {
        chainId: Number.isSafeInteger(tx.chainId) && tx.chainId > 0 ? tx.chainId : 8453,
        txDigest,
        blockHash: receiptBlockHash,
        envelopeDigest,
        expiresAt: receiptExpiresAt,
      },
      rcptFaults,
      now,
      this.scope,
    )

    const res = await settle(
      this.wallet.signTransaction({ tx, simulation: receiptView.receipt, trigger, nowMs: clock.nowMs }),
    )
    const view = await directViewOf(tx, receiptView.receipt)
    return {
      kind: "direct",
      command: [
        "wallet",
        "direct",
        trigger,
        clock.valid ? "1" : "0",
        clock.valid ? String(now) : "0",
        encodeTx(view, this.ids),
        encodeReceipt(receiptView, this.ids),
      ].join("\t"),
      outcome: res.ok !== undefined ? "ok" : `err:${res.tag}`,
      accepted: res.ok !== undefined,
      mustRefuse: trigger === "agent" || !clock.valid || txFaults.size > 0 || rcptFaults.size > 0,
      trigger,
      faults: [...txFaults, ...[...rcptFaults].map((f) => `receipt.${f}`), ...(clock.valid ? [] : ["now"])],
      transcript: res.transcript,
      signature: res.ok?.signature,
      signedDigest: res.ok?.canonicalEnvelopeDigest,
    }
  }
}
