import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Cause, Effect, Exit } from "effect"
import { SyncFencingError } from "@stax/core"
import {
  GENESIS_BLOCK_HASH,
  IntentConfirmationMismatchError,
  InvalidPayloadError,
  PayloadConflictError,
  foldEventsFromGenesis,
  openSqliteSyncStore,
  stableStringify,
  type PendingIntentRecord,
  type PersistedSyncEvent,
} from "./sqlite-sync.ts"

const ALICE = "0x1111111111111111111111111111111111111111"
const BOB = "0x2222222222222222222222222222222222222222"

function makeBlockHash(height: number, forkId: number): string {
  const hHex = height.toString(16).padStart(8, "0")
  const fHex = forkId.toString(16).padStart(8, "0")
  return `0x${hHex}${fHex}`.padEnd(66, "a")
}

describe("@stax/services Real node:sqlite Persistent Sync & Reorg Rollback Engine", () => {
  it("enforces atomic transactions, operationId idempotency, PayloadConflictError, and reorg rollback preserving pending intents", async () => {
    const store = openSqliteSyncStore({ path: ":memory:" })
    try {
      const b1 = makeBlockHash(1, 0)
      const b2 = makeBlockHash(2, 0)
      const b3 = makeBlockHash(3, 0)
      const b2Alt = makeBlockHash(2, 1)

      // Enqueue two user pending intents before chain events arrive
      const intent1 = await Effect.runPromise(
        store.enqueueIntent({
          intentId: "intent-1",
          actor: ALICE,
          actionType: "swap",
          payload: { tokenIn: "ETH", amount: "100" },
          createdAtMs: 1_000,
        }),
      )
      const intent2 = await Effect.runPromise(
        store.enqueueIntent({
          intentId: "intent-2",
          actor: BOB,
          actionType: "transfer",
          payload: { to: ALICE, amount: "50" },
          createdAtMs: 1_001,
        }),
      )

      // Append block 1 & block 2 (confirming intent-1 at block 2) & block 3
      const r1 = await Effect.runPromise(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          parentHash: GENESIS_BLOCK_HASH,
          actor: ALICE,
          payload: { balanceAlice: 1000, counter: 1 },
          timestampMs: 1_010,
        }),
      )
      expect(r1.applied).toBe(true)
      expect(r1.duplicate).toBe(false)

      // Duplicate operationId with logically identical payload (reordered keys) -> idempotent no-op
      const r1Dup = await Effect.runPromise(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          actor: ALICE,
          payload: { counter: 1, balanceAlice: 1000 },
          timestampMs: 1_011,
        }),
      )
      expect(r1Dup.applied).toBe(false)
      expect(r1Dup.duplicate).toBe(true)
      expect(r1Dup.meta.cursor).toBe(1)

      // Duplicate operationId with CONFLICTING payload -> PayloadConflictError (atomic rollback)
      const conflictExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          actor: ALICE,
          payload: { balanceAlice: 999_999, counter: 1 },
          timestampMs: 1_012,
        }),
      )
      expect(Exit.isFailure(conflictExit)).toBe(true)
      if (Exit.isFailure(conflictExit)) {
        expect(Cause.squash(conflictExit.cause)).toBeInstanceOf(PayloadConflictError)
      }

      // Duplicate operationId with identical payload but mismatched blockHash or blockHeight -> PayloadConflictError (Fable M1)
      const hashConflictExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b2Alt,
          actor: ALICE,
          payload: { balanceAlice: 1000, counter: 1 },
          timestampMs: 1_013,
        }),
      )
      expect(Exit.isFailure(hashConflictExit)).toBe(true)
      if (Exit.isFailure(hashConflictExit)) {
        expect(Cause.squash(hashConflictExit.cause)).toBeInstanceOf(PayloadConflictError)
      }

      const heightConflictExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 2,
          blockHash: b1,
          actor: ALICE,
          payload: { balanceAlice: 1000, counter: 1 },
          timestampMs: 1_014,
        }),
      )
      expect(Exit.isFailure(heightConflictExit)).toBe(true)
      if (Exit.isFailure(heightConflictExit)) {
        expect(Cause.squash(heightConflictExit.cause)).toBeInstanceOf(PayloadConflictError)
      }

      // Advance to block 2 (confirming intent-1 with actor + actionHash) and block 3 (deleting balanceAlice via tombstone null)
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-2",
          generation: 1,
          blockHeight: 2,
          blockHash: b2,
          parentHash: b1,
          actor: ALICE,
          payload: { balanceAlice: 900, swapped: true },
          timestampMs: 1_020,
          confirmsIntentId: "intent-1",
          confirmsActionHash: intent1.actionHash,
        }),
      )
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-3",
          generation: 1,
          blockHeight: 3,
          blockHash: b3,
          parentHash: b2,
          actor: BOB,
          payload: { balanceAlice: null, orphanKey: "doomed" },
          timestampMs: 1_030,
        }),
      )

      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)

      // Reorg rollback back to block 1:
      // - Deletes op-2 and op-3
      // - Increments generation to 2
      // - Restores intent-1 back to pending AND preserves intent-2 untouched!
      // - Restores balanceAlice = 1000 and removes swapped/orphanKey!
      const rollback = await Effect.runPromise(store.rollbackTo(1, b1, 2_000))
      expect(rollback.rolledBackCount).toBe(2)
      expect(rollback.newGeneration).toBe(2)
      expect(rollback.newCursor).toBe(1)
      expect(rollback.tipBlockHeight).toBe(1)
      expect(rollback.tipBlockHash).toBe(b1)
      expect(rollback.preservedPendingIntentsCount).toBe(2)

      const afterRollback = await Effect.runPromise(store.getSnapshot())
      expect(Object.getPrototypeOf(afterRollback.projection)).toBeNull()
      expect(afterRollback.projection).toEqual({ balanceAlice: 1000, counter: 1 })
      expect(afterRollback.pendingIntents.map((i) => [i.intentId, i.status])).toEqual([
        ["intent-1", "pending"],
        ["intent-2", "pending"],
      ])
      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)

      // Stale generation 1 write from orphaned fork is rejected by fencing token!
      const staleExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-stale",
          generation: 1,
          blockHeight: 2,
          blockHash: b2Alt,
          actor: BOB,
          payload: { stale: true },
          timestampMs: 2_010,
        }),
      )
      expect(Exit.isFailure(staleExit)).toBe(true)
      if (Exit.isFailure(staleExit)) {
        expect(Cause.squash(staleExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      // Fable M1: Fencing runs BEFORE duplicate detection (stale generation duplicate op-1 MUST fail with SyncFencingError!)
      const staleDupExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          actor: ALICE,
          payload: { balanceAlice: 1000, counter: 1 },
          timestampMs: 2_011,
        }),
      )
      expect(Exit.isFailure(staleDupExit)).toBe(true)
      if (Exit.isFailure(staleDupExit)) {
        expect(Cause.squash(staleDupExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      // New canonical fork write on generation 2 succeeds
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-2-canonical",
          generation: 2,
          blockHeight: 2,
          blockHash: b2Alt,
          parentHash: b1,
          actor: BOB,
          payload: { balanceAlice: 1050, reorgResolved: true },
          timestampMs: 2_020,
          confirmsIntentId: "intent-2",
          confirmsActionHash: intent2.actionHash,
        }),
      )
      const finalSnap = await Effect.runPromise(store.getSnapshot())
      expect(finalSnap.projection).toEqual({
        balanceAlice: 1050,
        counter: 1,
        reorgResolved: true,
      })
      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
    } finally {
      store.close()
    }
  })

  it("enforces strict generation fencing (no rogue bump), JSON/prototype safety, actor+action intent confirmation rollback, and header-chain + genesis + sparse height rollback verification (Astra M5, M6 + Fable H4, M1, M2)", async () => {
    const customGenesis = makeBlockHash(0, 42)
    const store = openSqliteSyncStore({ path: ":memory:", genesisBlockHash: customGenesis })
    try {
      const b1 = makeBlockHash(1, 0)
      const b5 = makeBlockHash(5, 0)
      const b6 = makeBlockHash(6, 0)

      // 1. Fable M1: Rogue writer attempting future generation (9e15 or meta.generation + 1) MUST be rejected!
      for (const rogueGen of [2, 9_000_000_000_000_000]) {
        const rogueExit = await Effect.runPromiseExit(
          store.appendEvent({
            operationId: `rogue-gen-${rogueGen}`,
            generation: rogueGen,
            blockHeight: 1,
            blockHash: b1,
            actor: ALICE,
            payload: { pwned: true },
            timestampMs: 1_000,
          }),
        )
        expect(Exit.isFailure(rogueExit)).toBe(true)
        if (Exit.isFailure(rogueExit)) {
          expect(Cause.squash(rogueExit.cause)).toBeInstanceOf(SyncFencingError)
        }
      }

      // 2. Fable M2: Reject non-JSON payload values (NaN, Infinity, undefined) and prototype-pollution keys
      const protoPollute = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>
      const badPayloads: Array<Record<string, unknown>> = [
        { bad: Number.NaN },
        { bad: Number.POSITIVE_INFINITY },
        { bad: Number.NEGATIVE_INFINITY },
        { bad: undefined },
        protoPollute,
        { constructor: { polluted: true } },
        { prototype: { polluted: true } },
        { nested: [1, Number.NaN] },
      ]
      for (let i = 0; i < badPayloads.length; i++) {
        const badExit = await Effect.runPromiseExit(
          store.appendEvent({
            operationId: `bad-payload-${i}`,
            generation: 1,
            blockHeight: 1,
            blockHash: b1,
            actor: ALICE,
            payload: badPayloads[i]!,
            timestampMs: 1_010 + i,
          }),
        )
        expect(Exit.isFailure(badExit)).toBe(true)
        if (Exit.isFailure(badExit)) {
          expect(Cause.squash(badExit.cause)).toBeInstanceOf(InvalidPayloadError)
        }
      }

      // 3. Astra M6 + Fable H4: parentHash mismatch against canonical tip (genesis) rejected!
      const badParentExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-bad-parent",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          parentHash: makeBlockHash(0, 999),
          actor: ALICE,
          payload: { a: 1 },
          timestampMs: 1_100,
        }),
      )
      expect(Exit.isFailure(badParentExit)).toBe(true)
      if (Exit.isFailure(badParentExit)) {
        expect(Cause.squash(badParentExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      // Valid block 1 linking to customGenesis succeeds
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-h1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          parentHash: customGenesis,
          actor: ALICE,
          payload: { step: 1 },
          timestampMs: 1_110,
        }),
      )

      // 4. Astra M5: Actor + Action-bound intent confirmation; mismatch rolls back the entire SQLite tx!
      const aliceIntent = await Effect.runPromise(
        store.enqueueIntent({
          intentId: "strict-intent-1",
          actor: ALICE,
          actionType: "swap",
          payload: { amount: 100 },
          createdAtMs: 1_115,
        }),
      )

      // 4a. Wrong actor (BOB trying to confirm ALICE's intent) -> IntentConfirmationMismatchError + full tx rollback
      const wrongActorExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-hijack-actor",
          generation: 1,
          blockHeight: 5,
          blockHash: b5,
          parentHash: b1,
          actor: BOB,
          payload: { hijacked: true },
          timestampMs: 1_120,
          confirmsIntentId: "strict-intent-1",
          confirmsActionHash: aliceIntent.actionHash,
        }),
      )
      expect(Exit.isFailure(wrongActorExit)).toBe(true)
      if (Exit.isFailure(wrongActorExit)) {
        expect(Cause.squash(wrongActorExit.cause)).toBeInstanceOf(IntentConfirmationMismatchError)
      }

      // 4b. Wrong actionHash -> IntentConfirmationMismatchError + full tx rollback
      const wrongHashExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-hijack-hash",
          generation: 1,
          blockHeight: 5,
          blockHash: b5,
          parentHash: b1,
          actor: ALICE,
          payload: { hijacked: true },
          timestampMs: 1_121,
          confirmsIntentId: "strict-intent-1",
          confirmsActionHash: "0x" + "ff".repeat(32),
        }),
      )
      expect(Exit.isFailure(wrongHashExit)).toBe(true)
      if (Exit.isFailure(wrongHashExit)) {
        expect(Cause.squash(wrongHashExit.cause)).toBeInstanceOf(IntentConfirmationMismatchError)
      }

      // 4c. Missing confirmsActionHash -> IntentConfirmationMismatchError + full tx rollback
      const missingHashExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-missing-hash",
          generation: 1,
          blockHeight: 5,
          blockHash: b5,
          parentHash: b1,
          actor: ALICE,
          payload: { hijacked: true },
          timestampMs: 1_122,
          confirmsIntentId: "strict-intent-1",
        }),
      )
      expect(Exit.isFailure(missingHashExit)).toBe(true)
      if (Exit.isFailure(missingHashExit)) {
        expect(Cause.squash(missingHashExit.cause)).toBeInstanceOf(IntentConfirmationMismatchError)
      }

      // Verify full atomic SQLite tx rollback: cursor is still 1, hijacked NOT in projection, intent still pending!
      const snapAfterRejectedConfirms = await Effect.runPromise(store.getSnapshot())
      expect(snapAfterRejectedConfirms.meta.cursor).toBe(1)
      expect(snapAfterRejectedConfirms.meta.tipBlockHeight).toBe(1)
      expect(snapAfterRejectedConfirms.projection).toEqual({ step: 1 })
      expect(snapAfterRejectedConfirms.pendingIntents[0]!.status).toBe("pending")

      // 4d. Valid confirmation with matching actor + actionHash succeeds!
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-h5",
          generation: 1,
          blockHeight: 5,
          blockHash: b5,
          parentHash: b1,
          actor: ALICE,
          payload: { step: 5 },
          timestampMs: 1_130,
          confirmsIntentId: "strict-intent-1",
          confirmsActionHash: aliceIntent.actionHash,
        }),
      )

      // 4e. Re-confirming already-confirmed intent fails with IntentConfirmationMismatchError (changes === 0) + rolls back!
      const doubleConfirmExit = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-h6-double",
          generation: 1,
          blockHeight: 6,
          blockHash: b6,
          parentHash: b5,
          actor: ALICE,
          payload: { step: 6 },
          timestampMs: 1_140,
          confirmsIntentId: "strict-intent-1",
          confirmsActionHash: aliceIntent.actionHash,
        }),
      )
      expect(Exit.isFailure(doubleConfirmExit)).toBe(true)
      if (Exit.isFailure(doubleConfirmExit)) {
        expect(Cause.squash(doubleConfirmExit.cause)).toBeInstanceOf(IntentConfirmationMismatchError)
      }
      expect((await Effect.runPromise(store.getSnapshot())).meta.tipBlockHeight).toBe(5)

      // 5. Astra M6 + Fable H4: Sparse height rollback (height 3 has NO checkpoint or event!) MUST be rejected!
      const sparseExit = await Effect.runPromiseExit(
        store.rollbackTo(3, makeBlockHash(3, 77), 1_200),
      )
      expect(Exit.isFailure(sparseExit)).toBe(true)
      if (Exit.isFailure(sparseExit)) {
        expect(Cause.squash(sparseExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      // 6. Height 0 rollback with WRONG genesis hash MUST be rejected!
      const badGenesisExit = await Effect.runPromiseExit(
        store.rollbackTo(0, GENESIS_BLOCK_HASH, 1_201),
      )
      expect(Exit.isFailure(badGenesisExit)).toBe(true)
      if (Exit.isFailure(badGenesisExit)) {
        expect(Cause.squash(badGenesisExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      // Height 0 rollback with REAL customGenesis succeeds!
      const rbGenesis = await Effect.runPromise(store.rollbackTo(0, customGenesis, 1_202))
      expect(rbGenesis.tipBlockHeight).toBe(0)
      expect(rbGenesis.tipBlockHash).toBe(customGenesis)
      expect(rbGenesis.newGeneration).toBe(2)
      expect(rbGenesis.rolledBackCount).toBe(2)
      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
    } finally {
      store.close()
    }
  })

  it("persists state durably across real disk close and reopen (crash recovery)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stax-sqlite-sync-"))
    const dbPath = join(dir, "sync.sqlite")

    try {
      const b1 = makeBlockHash(1, 0)
      const b2 = makeBlockHash(2, 0)
      const b2Fork = makeBlockHash(2, 9)

      // Phase 1: open DB on disk, write events + pending intents + reorg + new branch, then close
      const store1 = openSqliteSyncStore({ path: dbPath })
      await Effect.runPromise(
        store1.enqueueIntent({
          intentId: "disk-intent-1",
          actor: ALICE,
          actionType: "mint",
          payload: { qty: 3 },
          createdAtMs: 5_000,
        }),
      )
      await Effect.runPromise(
        store1.appendEvent({
          operationId: "disk-op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          actor: ALICE,
          payload: { k1: "v1", score: 10 },
          timestampMs: 5_010,
        }),
      )
      await Effect.runPromise(
        store1.appendEvent({
          operationId: "disk-op-2",
          generation: 1,
          blockHeight: 2,
          blockHash: b2,
          actor: BOB,
          payload: { k1: "orphaned", score: 99 },
          timestampMs: 5_020,
        }),
      )
      await Effect.runPromise(store1.rollbackTo(1, b1, 5_030))
      await Effect.runPromise(
        store1.appendEvent({
          operationId: "disk-op-2-fork",
          generation: 2,
          blockHeight: 2,
          blockHash: b2Fork,
          actor: ALICE,
          payload: { k2: "canonical", score: 42 },
          timestampMs: 5_040,
        }),
      )

      const snapBeforeClose = await Effect.runPromise(store1.getSnapshot())
      store1.close()

      // Phase 2: reopen fresh SqliteSyncStore handle from disk and verify bit-exact recovery
      const store2 = openSqliteSyncStore({ path: dbPath })
      try {
        const snapAfterReopen = await Effect.runPromise(store2.getSnapshot())
        expect(snapAfterReopen).toEqual(snapBeforeClose)
        expect(Object.getPrototypeOf(snapAfterReopen.projection)).toBeNull()
        expect(snapAfterReopen.meta.generation).toBe(2)
        expect(snapAfterReopen.meta.tipBlockHeight).toBe(2)
        expect(snapAfterReopen.meta.tipBlockHash).toBe(b2Fork)
        expect(snapAfterReopen.projection).toEqual({ k1: "v1", k2: "canonical", score: 42 })
        expect(snapAfterReopen.pendingIntents).toHaveLength(1)
        expect(snapAfterReopen.pendingIntents[0]!.intentId).toBe("disk-intent-1")
        expect(await Effect.runPromise(store2.verifyReplayEquivalence())).toBe(true)
      } finally {
        store2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("model-based fuzz (500 randomized steps): append, duplicate, conflict, stale fence, reorg rollback, and disk crash/reopen strictly match reference fold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stax-sqlite-fuzz-"))
    const dbPath = join(dir, "fuzz.sqlite")
    let store = openSqliteSyncStore({ path: dbPath })

    try {
      let seed = 0x57a8f00d
      const next = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed
      }

      // Independent pure reference model
      let modelGeneration = 1
      let modelCursor = 0
      let modelTipHeight = 0
      let modelTipHash = GENESIS_BLOCK_HASH
      let forkCounter = 0
      let opCounter = 0
      let intentCounter = 0
      const hashByHeight = new Map<number, string>([[0, GENESIS_BLOCK_HASH]])
      let modelEvents: Array<PersistedSyncEvent> = []
      const modelIntents = new Map<string, PendingIntentRecord>()
      const keysPool = ["k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7"]

      for (let step = 0; step < 500; step++) {
        const roll = next() % 100
        const now = 10_000 + step * 10

        if (roll < 42) {
          // 1. Canonical forward append (same height or advancing +1..+3)
          const heightDelta = next() % 3
          const nextHeight = modelTipHeight === 0 ? 1 : modelTipHeight + heightDelta
          let nextHash: string
          let parentHash: string | undefined
          if (nextHeight === modelTipHeight) {
            nextHash = modelTipHash
          } else {
            nextHash = makeBlockHash(nextHeight, forkCounter)
            parentHash = modelTipHash
            hashByHeight.set(nextHeight, nextHash)
          }
          const key = keysPool[next() % keysPool.length]!
          const isTombstone = (next() % 5) === 0
          const val = isTombstone ? null : (next() % 10_000)
          const opId = `op-${++opCounter}`

          // Occasionally confirm a pending intent (bound strictly to its actor + actionHash)
          const pendingList = [...modelIntents.values()].filter((i) => i.status === "pending")
          const confirmIntent =
            pendingList.length > 0 && (next() % 4) === 0
              ? pendingList[next() % pendingList.length]!
              : undefined
          const actor = confirmIntent !== undefined ? confirmIntent.actor : (next() & 1) === 0 ? ALICE : BOB

          const res = await Effect.runPromise(
            store.appendEvent({
              operationId: opId,
              generation: modelGeneration,
              blockHeight: nextHeight,
              blockHash: nextHash,
              ...(parentHash !== undefined ? { parentHash } : {}),
              actor,
              payload: { [key]: val },
              timestampMs: now,
              ...(confirmIntent !== undefined
                ? {
                    confirmsIntentId: confirmIntent.intentId,
                    confirmsActionHash: confirmIntent.actionHash,
                  }
                : {}),
            }),
          )

          expect(res.applied).toBe(true)
          expect(res.duplicate).toBe(false)

          modelCursor += 1
          modelTipHeight = nextHeight
          modelTipHash = nextHash
          modelEvents.push(res.event)
          if (confirmIntent !== undefined) {
            modelIntents.set(confirmIntent.intentId, {
              ...confirmIntent,
              status: "confirmed",
              confirmedOperationId: opId,
            })
          }
        } else if (roll < 54 && modelEvents.length > 0) {
          // 2. Duplicate operationId idempotent retry
          const target = modelEvents[next() % modelEvents.length]!
          const dup = await Effect.runPromise(
            store.appendEvent({
              operationId: target.operationId,
              generation: modelGeneration,
              blockHeight: target.blockHeight,
              blockHash: target.blockHash,
              actor: target.actor,
              payload: target.payload,
              timestampMs: now,
            }),
          )
          expect(dup.applied).toBe(false)
          expect(dup.duplicate).toBe(true)
        } else if (roll < 64 && modelEvents.length > 0) {
          // 3. Duplicate operationId with CONFLICTING payload -> MUST fail with PayloadConflictError
          const target = modelEvents[next() % modelEvents.length]!
          const conflictExit = await Effect.runPromiseExit(
            store.appendEvent({
              operationId: target.operationId,
              generation: modelGeneration,
              blockHeight: target.blockHeight,
              blockHash: target.blockHash,
              actor: target.actor,
              payload: { ...target.payload, __mutated: step },
              timestampMs: now,
            }),
          )
          expect(Exit.isFailure(conflictExit)).toBe(true)
          if (Exit.isFailure(conflictExit)) {
            expect(Cause.squash(conflictExit.cause)).toBeInstanceOf(PayloadConflictError)
          }
        } else if (roll < 72 && modelGeneration > 1) {
          // 4. Stale generation write -> MUST fail with SyncFencingError
          const staleExit = await Effect.runPromiseExit(
            store.appendEvent({
              operationId: `stale-${++opCounter}`,
              generation: modelGeneration - 1,
              blockHeight: modelTipHeight + 1,
              blockHash: makeBlockHash(modelTipHeight + 1, forkCounter + 99),
              actor: BOB,
              payload: { stale: true },
              timestampMs: now,
            }),
          )
          expect(Exit.isFailure(staleExit)).toBe(true)
          if (Exit.isFailure(staleExit)) {
            expect(Cause.squash(staleExit.cause)).toBeInstanceOf(SyncFencingError)
          }
        } else if (roll < 82) {
          // 5. Enqueue new pending user intent
          const intentId = `intent-${++intentCounter}`
          const rec = await Effect.runPromise(
            store.enqueueIntent({
              intentId,
              actor: (next() & 1) === 0 ? ALICE : BOB,
              actionType: "user_tx",
              payload: { step, amount: next() % 500 },
              createdAtMs: now,
            }),
          )
          modelIntents.set(intentId, rec)
        } else if (roll < 94 && modelTipHeight > 0) {
          // 6. Chain reorg rollback to a valid ancestor block height (including genesis 0!)
          const validHeights = [...hashByHeight.keys()].filter((h) => h <= modelTipHeight)
          const ancestorHeight = validHeights[next() % validHeights.length]!
          const ancestorHash = hashByHeight.get(ancestorHeight)!

          const rb = await Effect.runPromise(store.rollbackTo(ancestorHeight, ancestorHash, now))

          const orphanedOpIds = new Set(
            modelEvents.filter((e) => e.blockHeight > ancestorHeight).map((e) => e.operationId),
          )
          expect(rb.rolledBackCount).toBe(orphanedOpIds.size)

          modelEvents = modelEvents.filter((e) => e.blockHeight <= ancestorHeight)
          for (const h of [...hashByHeight.keys()]) {
            if (h > ancestorHeight) hashByHeight.delete(h)
          }
          for (const [id, intent] of modelIntents.entries()) {
            if (
              intent.confirmedOperationId !== undefined &&
              orphanedOpIds.has(intent.confirmedOperationId)
            ) {
              modelIntents.set(id, {
                intentId: intent.intentId,
                actor: intent.actor,
                actionType: intent.actionType,
                actionHash: intent.actionHash,
                payload: intent.payload,
                createdAtMs: intent.createdAtMs,
                status: "pending",
              })
            }
          }

          modelGeneration += 1
          modelCursor = modelEvents.length > 0 ? modelEvents[modelEvents.length - 1]!.cursor : 0
          modelTipHeight = ancestorHeight
          modelTipHash = ancestorHash
          forkCounter += 1

          expect(rb.newGeneration).toBe(modelGeneration)
          expect(rb.newCursor).toBe(modelCursor)
        } else {
          // 7. Simulated process crash & reopen from disk!
          store.close()
          store = openSqliteSyncStore({ path: dbPath })
        }

        // Strict model-equivalence check after EVERY step (all 500 steps!)
        const snap = await Effect.runPromise(store.getSnapshot())
        expect(snap.meta.generation).toBe(modelGeneration)
        expect(snap.meta.cursor).toBe(modelCursor)
        expect(snap.meta.tipBlockHeight).toBe(modelTipHeight)
        expect(snap.meta.tipBlockHash).toBe(modelTipHash)
        expect(snap.events.length).toBe(modelEvents.length)

        const expectedProjection = foldEventsFromGenesis(modelEvents)
        expect(stableStringify(snap.projection)).toBe(stableStringify(expectedProjection))
        expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)

        // Verify EVERY pending intent in model is preserved in SQLite
        const expectedIntents = [...modelIntents.values()].sort(
          (a, b) => a.createdAtMs - b.createdAtMs || a.intentId.localeCompare(b.intentId),
        )
        expect(snap.pendingIntents).toEqual(expectedIntents)
      }
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("@stax/services recordBlockCheckpoint header-chain linkage (regression)", () => {
  // A checkpoint below the latest recorded one has no link this store can verify. It used to be
  // accepted, and `rollbackTo()` then adopted the unverified hash as the canonical ancestor.
  async function storeWithEventsAt1And10() {
    const store = openSqliteSyncStore({ path: ":memory:" })
    const b1 = makeBlockHash(1, 0)
    const b10 = makeBlockHash(10, 0)
    await Effect.runPromise(
      store.appendEvent({
        operationId: "op-1",
        generation: 1,
        blockHeight: 1,
        blockHash: b1,
        parentHash: GENESIS_BLOCK_HASH,
        actor: ALICE,
        payload: { step: 1 },
        timestampMs: 1_000,
      }),
    )
    await Effect.runPromise(
      store.appendEvent({
        operationId: "op-10",
        generation: 1,
        blockHeight: 10,
        blockHash: b10,
        parentHash: b1,
        actor: ALICE,
        payload: { step: 10 },
        timestampMs: 1_010,
      }),
    )
    return { store, b1, b10 }
  }

  it("refuses a checkpoint between recorded heights, so rollback cannot adopt it", async () => {
    const { store } = await storeWithEventsAt1And10()
    try {
      const evil = makeBlockHash(5, 666)
      const insertExit = await Effect.runPromiseExit(
        store.recordBlockCheckpoint({ blockHeight: 5, blockHash: evil, parentHash: makeBlockHash(4, 666) }),
      )
      expect(Exit.isFailure(insertExit)).toBe(true)
      if (Exit.isFailure(insertExit)) {
        expect(Cause.squash(insertExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      const rollbackExit = await Effect.runPromiseExit(store.rollbackTo(5, evil, 2_000))
      expect(Exit.isFailure(rollbackExit)).toBe(true)
      if (Exit.isFailure(rollbackExit)) {
        expect(Cause.squash(rollbackExit.cause)).toBeInstanceOf(SyncFencingError)
      }

      const snapshot = await Effect.runPromise(store.getSnapshot())
      expect(snapshot.meta.generation).toBe(1)
      expect(snapshot.meta.tipBlockHeight).toBe(10)
    } finally {
      store.close()
    }
  })

  it("still accepts an exact replay and a linked checkpoint above the latest one", async () => {
    const { store, b1, b10 } = await storeWithEventsAt1And10()
    try {
      const replay = await Effect.runPromise(
        store.recordBlockCheckpoint({ blockHeight: 1, blockHash: b1, parentHash: GENESIS_BLOCK_HASH }),
      )
      expect(replay.blockHash).toBe(b1)

      const b12 = makeBlockHash(12, 0)
      const linked = await Effect.runPromise(
        store.recordBlockCheckpoint({ blockHeight: 12, blockHash: b12, parentHash: b10 }),
      )
      expect(linked.blockHeight).toBe(12)

      const unlinkedExit = await Effect.runPromiseExit(
        store.recordBlockCheckpoint({
          blockHeight: 14,
          blockHash: makeBlockHash(14, 0),
          parentHash: makeBlockHash(13, 9),
        }),
      )
      expect(Exit.isFailure(unlinkedExit)).toBe(true)

      const conflictExit = await Effect.runPromiseExit(
        store.recordBlockCheckpoint({ blockHeight: 1, blockHash: makeBlockHash(1, 9), parentHash: GENESIS_BLOCK_HASH }),
      )
      expect(Exit.isFailure(conflictExit)).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe("@stax/services rollbackTo ancestor-only (regression)", () => {
  // appendEvent used to link a new block to the event tip even when checkpoints were recorded
  // above that tip. The new block then sat on a different branch from those checkpoints, and
  // rollbackTo() adopted one of them as "ancestor" although it was not on the tip's chain.
  it("refuses a block that links past recorded checkpoints, so every checkpoint stays an ancestor", async () => {
    const store = openSqliteSyncStore({ path: ":memory:" })
    try {
      const b1 = makeBlockHash(1, 0)
      const b2 = makeBlockHash(2, 0)
      const c3 = makeBlockHash(3, 0)
      const c6 = makeBlockHash(6, 0)
      const append = (height: number, hash: string, parentHash: string, op: string) =>
        store.appendEvent({
          operationId: op,
          generation: 1,
          blockHeight: height,
          blockHash: hash,
          parentHash,
          actor: ALICE,
          payload: { height },
          timestampMs: 1_000 + height,
        })
      await Effect.runPromise(append(1, b1, GENESIS_BLOCK_HASH, "op-1"))
      await Effect.runPromise(append(2, b2, b1, "op-2"))
      await Effect.runPromise(store.recordBlockCheckpoint({ blockHeight: 3, blockHash: c3, parentHash: b2 }))
      await Effect.runPromise(store.recordBlockCheckpoint({ blockHeight: 6, blockHash: c6, parentHash: c3 }))

      // Block 7 claims block 2 as parent. That forks away from checkpoints 3 and 6.
      const forkExit = await Effect.runPromiseExit(append(7, makeBlockHash(7, 9), b2, "op-7-fork"))
      expect(Exit.isFailure(forkExit)).toBe(true)
      if (Exit.isFailure(forkExit)) {
        expect(Cause.squash(forkExit.cause)).toBeInstanceOf(SyncFencingError)
      }
      // A block between recorded checkpoints that is not itself a checkpoint is unverifiable.
      const betweenExit = await Effect.runPromiseExit(append(4, makeBlockHash(4, 9), c3, "op-4"))
      expect(Exit.isFailure(betweenExit)).toBe(true)
      expect((await Effect.runPromise(store.getSnapshot())).meta.tipBlockHeight).toBe(2)

      // Block 7 on top of the newest checkpoint is accepted, and so is an event for a recorded
      // checkpoint height... but only before the tip has moved past it.
      const b7 = makeBlockHash(7, 0)
      const ok7 = await Effect.runPromise(append(7, b7, c6, "op-7"))
      expect(ok7.applied).toBe(true)

      // Both recorded checkpoints are now real ancestors of the tip, so rollback to them is valid.
      const rb = await Effect.runPromise(store.rollbackTo(6, c6, 2_000))
      expect(rb.tipBlockHeight).toBe(6)
      expect(rb.tipBlockHash).toBe(c6)
      expect(rb.rolledBackCount).toBe(1)
      expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
    } finally {
      store.close()
    }
  })

  it("accepts an event for a recorded checkpoint height when hash and parent match the record", async () => {
    const store = openSqliteSyncStore({ path: ":memory:" })
    try {
      const b1 = makeBlockHash(1, 0)
      const c3 = makeBlockHash(3, 0)
      await Effect.runPromise(
        store.appendEvent({
          operationId: "op-1",
          generation: 1,
          blockHeight: 1,
          blockHash: b1,
          parentHash: GENESIS_BLOCK_HASH,
          actor: ALICE,
          payload: { n: 1 },
          timestampMs: 1_000,
        }),
      )
      await Effect.runPromise(store.recordBlockCheckpoint({ blockHeight: 3, blockHash: c3, parentHash: b1 }))
      const wrongHash = await Effect.runPromiseExit(
        store.appendEvent({
          operationId: "op-3-bad",
          generation: 1,
          blockHeight: 3,
          blockHash: makeBlockHash(3, 7),
          parentHash: b1,
          actor: ALICE,
          payload: { n: 3 },
          timestampMs: 1_003,
        }),
      )
      expect(Exit.isFailure(wrongHash)).toBe(true)
      const ok = await Effect.runPromise(
        store.appendEvent({
          operationId: "op-3",
          generation: 1,
          blockHeight: 3,
          blockHash: c3,
          parentHash: b1,
          actor: ALICE,
          payload: { n: 3 },
          timestampMs: 1_003,
        }),
      )
      expect(ok.applied).toBe(true)
      expect((await Effect.runPromise(store.getSnapshot())).meta.tipBlockHash).toBe(c3)
    } finally {
      store.close()
    }
  })
})
