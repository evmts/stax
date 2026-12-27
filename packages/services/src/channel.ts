import { Context, Effect, Layer, Semaphore } from "effect"
import {
  JournalIntegrityError,
  type Bytes32,
  type EthAddress,
  type HexString,
} from "@stax/core"

/**
 * v1.1 State Channel Seam: Hash-chained EIP-712 event journal entry.
 * Each entry cryptographically commits to `openingHash`, `seq`, `prevHead`, `actor`,
 * canonical `payload`, resulting `stateHash`, and actor EIP-712 `signature`.
 */
export interface JournalEntry<TPayload = unknown> {
  readonly openingHash: Bytes32
  readonly seq: number
  readonly prevHead: Bytes32
  readonly actor: EthAddress
  readonly payload: TPayload
  readonly stateHash: Bytes32
  readonly signature: HexString
}

export interface JournalRecord<TPayload = unknown> extends JournalEntry<TPayload> {
  readonly headHash: Bytes32
}

const encoder = new TextEncoder()

function toHexBytes32(bytes: Uint8Array): Bytes32 {
  let out = "0x"
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

export async function hashJournalEntry(entry: JournalEntry): Promise<Bytes32> {
  const canonical = JSON.stringify({
    openingHash: entry.openingHash.toLowerCase(),
    seq: entry.seq,
    prevHead: entry.prevHead.toLowerCase(),
    actor: entry.actor.toLowerCase(),
    payload: entry.payload,
    stateHash: entry.stateHash.toLowerCase(),
    signature: entry.signature.toLowerCase(),
  })
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical))
  return toHexBytes32(new Uint8Array(digest))
}

export interface JournalStoreShape {
  readonly openingHash: () => Effect.Effect<Bytes32>
  readonly head: () => Effect.Effect<Bytes32>
  readonly entries: () => Effect.Effect<ReadonlyArray<JournalRecord>>
  readonly append: (entry: JournalEntry) => Effect.Effect<JournalRecord, JournalIntegrityError>
  readonly verifyChain: () => Effect.Effect<boolean, JournalIntegrityError>
}

export class JournalStore extends Context.Service<JournalStore, JournalStoreShape>()(
  "@stax/services/JournalStore",
) {}

export function makeInMemoryJournalStore(openingHash: Bytes32): JournalStoreShape {
  // Hashing is async, so the chain checks and the push must run as one exclusive step.
  const semaphore = Semaphore.makeUnsafe(1)
  const log: Array<JournalRecord> = []
  let currentHead: Bytes32 = openingHash

  return {
    openingHash: () => Effect.succeed(openingHash),
    head: () => Effect.sync(() => currentHead),
    entries: () => Effect.sync(() => [...log]),

    append: (entry) =>
      Effect.gen(function* () {
        const expectedSeq = log.length
        if (entry.openingHash.toLowerCase() !== openingHash.toLowerCase()) {
          return yield* Effect.fail(
            new JournalIntegrityError({
              seq: entry.seq,
              reason: `openingHash mismatch: expected ${openingHash}, got ${entry.openingHash}`,
            }),
          )
        }
        if (entry.seq !== expectedSeq) {
          return yield* Effect.fail(
            new JournalIntegrityError({
              seq: entry.seq,
              reason: `Non-contiguous seq: expected ${expectedSeq}, got ${entry.seq}`,
            }),
          )
        }
        if (entry.prevHead.toLowerCase() !== currentHead.toLowerCase()) {
          return yield* Effect.fail(
            new JournalIntegrityError({
              seq: entry.seq,
              reason: `Broken hash chain at seq ${entry.seq}: prevHead does not match current head`,
            }),
          )
        }
        if (!entry.signature.startsWith("0x") || entry.signature.length < 10) {
          return yield* Effect.fail(
            new JournalIntegrityError({
              seq: entry.seq,
              reason: "Missing or malformed EIP-712 signature",
            }),
          )
        }

        const headHash = yield* Effect.tryPromise({
          try: () => hashJournalEntry(entry),
          catch: (cause) =>
            new JournalIntegrityError({
              seq: entry.seq,
              reason: `Entry cannot be hashed: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        })
        const record: JournalRecord = { ...entry, headHash }
        log.push(record)
        currentHead = headHash
        return record
      }).pipe(semaphore.withPermits(1)),

    verifyChain: () =>
      Effect.gen(function* () {
        let expectedPrev: Bytes32 = openingHash
        for (let i = 0; i < log.length; i++) {
          const item = log[i]!
          if (item.seq !== i) {
            return yield* Effect.fail(
              new JournalIntegrityError({ seq: i, reason: `Sequence gap at index ${i}` }),
            )
          }
          if (item.prevHead.toLowerCase() !== expectedPrev.toLowerCase()) {
            return yield* Effect.fail(
              new JournalIntegrityError({ seq: i, reason: `prevHead mismatch at index ${i}` }),
            )
          }
          const recomputed = yield* Effect.promise(() =>
            hashJournalEntry({
              openingHash: item.openingHash,
              seq: item.seq,
              prevHead: item.prevHead,
              actor: item.actor,
              payload: item.payload,
              stateHash: item.stateHash,
              signature: item.signature,
            }),
          )
          if (recomputed !== item.headHash) {
            return yield* Effect.fail(
              new JournalIntegrityError({ seq: i, reason: `Tampered record hash at index ${i}` }),
            )
          }
          expectedPrev = item.headHash
        }
        return true
      }),
  }
}

export const JournalStoreMemory = (openingHash: Bytes32): Layer.Layer<JournalStore> =>
  Layer.sync(JournalStore, () => makeInMemoryJournalStore(openingHash))

/**
 * SettlementAdapter tagged union:
 * - v1: DirectTx (standard on-chain submission)
 * - v1.1 slots: ChannelEscrow (optimistic state-channel close) & ChannelZk (ZK proof settlement)
 */
export type SettlementPlan =
  | {
      readonly _tag: "DirectTx"
      readonly chainId: number
      readonly to: EthAddress
      readonly calldata: HexString
      readonly valueWei: bigint
    }
  | {
      readonly _tag: "ChannelEscrow"
      readonly chainId: number
      readonly escrowContract: EthAddress
      readonly openingHash: Bytes32
      readonly finalHead: Bytes32
      readonly finalSeq: number
      readonly cosignatures: ReadonlyArray<HexString>
    }
  | {
      readonly _tag: "ChannelZk"
      readonly chainId: number
      readonly verifierContract: EthAddress
      readonly openingHash: Bytes32
      readonly finalHead: Bytes32
      readonly proofBytes: HexString
      readonly publicInputsHash: Bytes32
    }

export interface SettlementReceipt {
  readonly mode: SettlementPlan["_tag"]
  readonly accepted: boolean
  readonly referenceHash: Bytes32
}

export interface SettlementAdapterShape {
  readonly settle: (plan: SettlementPlan) => Effect.Effect<SettlementReceipt, JournalIntegrityError>
}

export class SettlementAdapter extends Context.Service<SettlementAdapter, SettlementAdapterShape>()(
  "@stax/services/SettlementAdapter",
) {}

export const SettlementAdapterReference: Layer.Layer<SettlementAdapter> = Layer.succeed(
  SettlementAdapter,
  {
    settle: (plan) =>
      Effect.promise(async () => {
        const canonical = JSON.stringify(plan, (_, v) => (typeof v === "bigint" ? v.toString() : v))
        const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical))
        return {
          mode: plan._tag,
          accepted: true,
          referenceHash: toHexBytes32(new Uint8Array(digest)),
        }
      }),
  },
)
