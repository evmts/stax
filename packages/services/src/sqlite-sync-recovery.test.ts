import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { SyncFencingError } from "@stax/core"
import {
  GENESIS_BLOCK_HASH,
  SqliteStorageError,
  computeIntentActionHash,
  openSqliteSyncStore,
  type SqliteAppendEventInput,
  type SqliteSyncSnapshot,
  type SqliteSyncStore,
} from "./sqlite-sync.ts"

// Failure and recovery of the on-disk store: a killed process, a failed write, a second open handle,
// and damaged rows. Expected states are written out by hand, never derived from the store.

const ALICE = "0x1111111111111111111111111111111111111111"
const B1 = `0x${"b1".repeat(32)}`
const B2 = `0x${"b2".repeat(32)}`
const B2_FORK = `0x${"f2".repeat(32)}`
const MINT_HASH = computeIntentActionHash("mint", { qty: 3 })

const DEPOSIT: SqliteAppendEventInput = {
  operationId: "op-deposit",
  generation: 1,
  blockHeight: 1,
  blockHash: B1,
  parentHash: GENESIS_BLOCK_HASH,
  actor: ALICE,
  payload: { balance: "10", note: "hello" },
  timestampMs: 1_010,
}
/** Touches every table: a new block, an upsert, an insert, a tombstone, and an intent confirmation. */
const MINT: SqliteAppendEventInput = {
  operationId: "op-mint",
  generation: 1,
  blockHeight: 2,
  blockHash: B2,
  parentHash: B1,
  actor: ALICE,
  payload: { balance: "7", minted: 3, note: null },
  timestampMs: 1_020,
  confirmsIntentId: "intent-mint",
  confirmsActionHash: MINT_HASH,
}
const ROLLBACK_AT_MS = 1_030

const depositEvent = {
  cursor: 1,
  operationId: "op-deposit",
  generation: 1,
  blockHeight: 1,
  blockHash: B1,
  actor: ALICE,
  payload: { balance: "10", note: "hello" },
  timestampMs: 1_010,
}
const mintEvent = {
  cursor: 2,
  operationId: "op-mint",
  generation: 1,
  blockHeight: 2,
  blockHash: B2,
  actor: ALICE,
  payload: { balance: "7", minted: 3, note: null },
  timestampMs: 1_020,
}
const pendingIntent = {
  intentId: "intent-mint",
  actor: ALICE,
  actionType: "mint",
  actionHash: MINT_HASH,
  payload: { qty: 3 },
  createdAtMs: 1_000,
  status: "pending" as const,
}
const DEPOSITED: SqliteSyncSnapshot = {
  meta: {
    cursor: 1,
    generation: 1,
    tipBlockHeight: 1,
    tipBlockHash: B1,
    genesisHash: GENESIS_BLOCK_HASH,
    updatedAtMs: 1_010,
  },
  projection: { balance: "10", note: "hello" },
  events: [depositEvent],
  pendingIntents: [pendingIntent],
}
const MINTED: SqliteSyncSnapshot = {
  meta: {
    cursor: 2,
    generation: 1,
    tipBlockHeight: 2,
    tipBlockHash: B2,
    genesisHash: GENESIS_BLOCK_HASH,
    updatedAtMs: 1_020,
  },
  projection: { balance: "7", minted: 3 },
  events: [depositEvent, mintEvent],
  pendingIntents: [{ ...pendingIntent, status: "confirmed", confirmedOperationId: "op-mint" }],
}
/** The mint block was orphaned: same content as DEPOSITED, under a new fencing generation. */
const ROLLED_BACK: SqliteSyncSnapshot = {
  ...DEPOSITED,
  meta: { ...DEPOSITED.meta, generation: 2, updatedAtMs: ROLLBACK_AT_MS },
}

type Operation = "append" | "rollback"
const BEFORE = { append: DEPOSITED, rollback: MINTED }
const AFTER = { append: MINTED, rollback: ROLLED_BACK }

const run = Effect.runPromise
const failure = <A, E>(effect: Effect.Effect<A, E>): Promise<E> => run(Effect.flip(effect))

async function withDbDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "stax-sqlite-recovery-"))
  try {
    await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withStore<T>(path: string, body: (store: SqliteSyncStore) => Promise<T>): Promise<T> {
  const store = openSqliteSyncStore({ path })
  try {
    return await body(store)
  } finally {
    store.close()
  }
}

/** Runs SQL on an independent plain connection. */
function sql(path: string, statement: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(statement)
  } finally {
    db.close()
  }
}

/** Creates a database in the state that precedes `operation`. */
async function seed(path: string, operation: Operation): Promise<void> {
  await withStore(path, async (store) => {
    await run(
      store.enqueueIntent({
        intentId: "intent-mint",
        actor: ALICE,
        actionType: "mint",
        payload: { qty: 3 },
        createdAtMs: 1_000,
      }),
    )
    await run(store.appendEvent(DEPOSIT))
    if (operation === "rollback") await run(store.appendEvent(MINT))
    expect(await run(store.getSnapshot())).toEqual(BEFORE[operation])
  })
}

const perform = (store: SqliteSyncStore, operation: Operation) =>
  operation === "append"
    ? run(store.appendEvent(MINT))
    : run(store.rollbackTo(1, B1, ROLLBACK_AT_MS))

/** After a rollback the fork block must link straight to block 1, so no orphan header remains. */
async function expectForkContinues(store: SqliteSyncStore): Promise<void> {
  const fork = await run(
    store.appendEvent({
      operationId: "op-fork",
      generation: 2,
      blockHeight: 2,
      blockHash: B2_FORK,
      parentHash: B1,
      actor: ALICE,
      payload: { balance: "12" },
      timestampMs: 1_040,
    }),
  )
  expect(fork.applied).toBe(true)
  expect(fork.meta.cursor).toBe(2)
  expect((await run(store.getSnapshot())).projection).toEqual({ balance: "12", note: "hello" })
}

/**
 * Child process that performs one operation and dies by SIGKILL: immediately before its
 * `killAt`-th write or transaction statement, or right after the store acknowledged the operation.
 */
const CRASH_CHILD = `
  const { DatabaseSync, StatementSync } = await import("node:sqlite")
  const { writeSync } = await import("node:fs")
  const { Effect } = await import("effect")
  const [modulePath, dbPath, operation, killAt, mint, hash, at] = JSON.parse(process.env.STAX_CRASH_CHILD)
  const { openSqliteSyncStore } = await import(modulePath)
  const store = openSqliteSyncStore({ path: dbPath })
  let calls = 0
  for (const [proto, name] of [[DatabaseSync.prototype, "exec"], [StatementSync.prototype, "run"]]) {
    const original = proto[name]
    proto[name] = function (...args) {
      calls += 1
      if (calls === killAt) {
        writeSync(1, "interrupted")
        process.kill(process.pid, "SIGKILL")
      }
      return original.apply(this, args)
    }
  }
  await Effect.runPromise(operation === "append" ? store.appendEvent(mint) : store.rollbackTo(1, hash, at))
  writeSync(1, "acknowledged")
  process.kill(process.pid, "SIGKILL")
`

function crashDuring(path: string, operation: Operation, killAt: number): string {
  const child = Bun.spawnSync([process.execPath, "-e", CRASH_CHILD], {
    cwd: import.meta.dir,
    env: {
      ...process.env,
      STAX_CRASH_CHILD: JSON.stringify([
        join(import.meta.dir, "sqlite-sync.ts"),
        path,
        operation,
        killAt,
        MINT,
        B1,
        ROLLBACK_AT_MS,
      ]),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(child.stderr.toString()).toBe("")
  expect(child.signalCode).toBe("SIGKILL")
  return child.stdout.toString()
}

describe("@stax/services SqliteSyncStore recovery from a killed process", () => {
  for (const operation of ["append", "rollback"] as const) {
    it(`${operation}: a kill at any write leaves all or nothing, and a retry completes it once`, async () => {
      await withDbDir(async (dir) => {
        let interrupted = 0
        for (let killAt = 1; ; killAt++) {
          expect(killAt).toBeLessThan(50)
          const path = join(dir, `${killAt}.sqlite`)
          await seed(path, operation)
          const outcome = crashDuring(path, operation, killAt)

          const acknowledged = outcome === "acknowledged"
          if (!acknowledged) {
            expect(outcome).toBe("interrupted")
            interrupted += 1
          }
          await withStore(path, async (store) => {
            const recovered = await run(store.getSnapshot())
            const committed = Bun.deepEquals(recovered, AFTER[operation])
            // An acknowledged operation is durable. An interrupted one is never half applied.
            expect({ killAt, state: recovered }).toEqual({
              killAt,
              state: acknowledged || committed ? AFTER[operation] : BEFORE[operation],
            })

            if (operation === "append") {
              // The client cannot know whether the lost reply was a commit, so it sends the same event.
              const retry = await run(store.appendEvent(MINT))
              expect(retry).toMatchObject({ applied: !committed, duplicate: committed })
            } else if (!committed) {
              await perform(store, operation)
            }
            expect(await run(store.getSnapshot())).toEqual(AFTER[operation])
            expect(await run(store.verifyReplayEquivalence())).toBe(true)
            if (operation === "rollback") await expectForkContinues(store)
          })
          if (acknowledged) break
        }
        // Guards against a sweep that never interrupted a write.
        expect(interrupted).toBeGreaterThanOrEqual(3)
      })
    }, 60_000)
  }
})

describe("@stax/services SqliteSyncStore recovery from a failed write", () => {
  const FAULTS: Record<Operation, ReadonlyArray<string>> = {
    append: [
      "INSERT ON block_checkpoints",
      "INSERT ON events",
      "INSERT ON projection_rows",
      "DELETE ON projection_rows",
      "UPDATE ON pending_intents",
      "UPDATE ON sync_meta",
    ],
    rollback: [
      "UPDATE ON pending_intents",
      "DELETE ON events",
      "DELETE ON block_checkpoints",
      "DELETE ON projection_rows",
      "INSERT ON projection_rows",
      "UPDATE ON sync_meta",
    ],
  }

  for (const operation of ["append", "rollback"] as const) {
    for (const fault of FAULTS[operation]) {
      it(`${operation}: a failed ${fault} is a typed error, undoes everything, and the open store still works`, async () => {
        await withDbDir(async (dir) => {
          const path = join(dir, "sync.sqlite")
          await seed(path, operation)
          await withStore(path, async (store) => {
            // RAISE(FAIL) keeps the statement's and the transaction's earlier writes, like a full disk
            // can. Only an explicit ROLLBACK by the store undoes them.
            sql(path, `CREATE TRIGGER fault AFTER ${fault} BEGIN SELECT RAISE(FAIL, 'injected write fault'); END`)

            const error: unknown =
              operation === "append"
                ? await failure(store.appendEvent(MINT))
                : await failure(store.rollbackTo(1, B1, ROLLBACK_AT_MS))
            expect(error).toBeInstanceOf(SqliteStorageError)
            expect(error).toMatchObject({
              operation: operation === "append" ? "appendEvent" : "rollbackTo",
              reason: expect.stringContaining("injected write fault"),
            })
            expect(await run(store.getSnapshot())).toEqual(BEFORE[operation])

            // The second connection can write, so the failed operation released its lock.
            sql(path, "DROP TRIGGER fault")
            await perform(store, operation)
            expect(await run(store.getSnapshot())).toEqual(AFTER[operation])
            if (operation === "rollback") await expectForkContinues(store)
          })
        })
      })
    }
  }
})

describe("@stax/services SqliteSyncStore shared by two open handles", () => {
  it("fences a handle that did not see the other handle's reorg, then lets it continue on the fork", async () => {
    await withDbDir(async (dir) => {
      const path = join(dir, "sync.sqlite")
      await seed(path, "rollback")
      await withStore(path, (desktop) =>
        withStore(path, async (web) => {
          expect(await run(web.getSnapshot())).toEqual(MINTED)
          await run(desktop.rollbackTo(1, B1, ROLLBACK_AT_MS))

          const late = await failure(
            web.appendEvent({
              operationId: "op-late",
              generation: 1,
              blockHeight: 3,
              blockHash: `0x${"b3".repeat(32)}`,
              parentHash: B2,
              actor: ALICE,
              payload: { balance: "0" },
              timestampMs: 1_035,
            }),
          )
          expect(late).toBeInstanceOf(SyncFencingError)
          expect(late).toMatchObject({ expectedGeneration: 2, actualGeneration: 1 })
          expect(await run(web.getSnapshot())).toEqual(ROLLED_BACK)
          await expectForkContinues(web)
          expect(await run(desktop.getSnapshot())).toEqual(await run(web.getSnapshot()))
        }),
      )
    })
  })

  it("waits for another process's open transaction and appends after its commit", async () => {
    await withDbDir(async (dir) => {
      const path = join(dir, "sync.sqlite")
      await seed(path, "append")
      // A plain writer that holds the write lock for a moment. It stands for a second Stax process.
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
          const { DatabaseSync } = await import("node:sqlite")
          const { writeSync } = await import("node:fs")
          const db = new DatabaseSync(process.env.STAX_LOCK_DB)
          db.exec("BEGIN IMMEDIATE")
          db.exec("UPDATE sync_meta SET generation = 2, updated_at_ms = 1015 WHERE id = 1")
          writeSync(1, "locked")
          await Bun.sleep(400)
          db.exec("COMMIT")
          db.close()
          `,
        ],
        { env: { ...process.env, STAX_LOCK_DB: path }, stdout: "pipe", stderr: "inherit" },
      )
      try {
        await withStore(path, async (store) => {
          const first = await holder.stdout.getReader().read()
          expect(new TextDecoder().decode(first.value)).toBe("locked")
          // Generation 2 exists only once the other writer commits.
          const result = await run(store.appendEvent({ ...MINT, generation: 2 }))
          expect(result).toMatchObject({ applied: true, meta: { cursor: 2, generation: 2 } })
        })
        expect(await holder.exited).toBe(0)
      } finally {
        holder.kill()
      }
    })
  })
})

describe("@stax/services SqliteSyncStore with damaged rows", () => {
  it("detects a projection that differs from the event log, and a rollback to the tip repairs it", async () => {
    await withDbDir(async (dir) => {
      const path = join(dir, "sync.sqlite")
      await seed(path, "rollback")
      for (const damage of [
        `UPDATE projection_rows SET value_json = '"9999"' WHERE row_key = 'balance'`,
        "DELETE FROM projection_rows WHERE row_key = 'minted'",
        `INSERT INTO projection_rows VALUES ('note', '"hello"', 1, 1)`,
      ]) {
        sql(path, damage)
        await withStore(path, async (store) => {
          expect({ damage, intact: await run(store.verifyReplayEquivalence()) }).toEqual({ damage, intact: false })
          expect((await run(store.rollbackTo(2, B2, 1_050))).rolledBackCount).toBe(0)
          const repaired = await run(store.getSnapshot())
          expect(repaired.projection).toEqual({ balance: "7", minted: 3 })
          expect(repaired.events).toEqual(MINTED.events)
          expect(repaired.pendingIntents).toEqual(MINTED.pendingIntents)
          expect(await run(store.verifyReplayEquivalence())).toBe(true)
        })
      }
    })
  })

  it("a rollback that cannot replay a damaged event is a typed error and discards nothing", async () => {
    await withDbDir(async (dir) => {
      const path = join(dir, "sync.sqlite")
      await seed(path, "rollback")
      sql(path, `UPDATE events SET payload_json = '{"balance":' WHERE cursor = 1`)
      await withStore(path, async (store) => {
        expect(await failure(store.getSnapshot())).toBeInstanceOf(SqliteStorageError)
        expect(await failure(store.verifyReplayEquivalence())).toBeInstanceOf(SqliteStorageError)
        expect(await failure(store.rollbackTo(1, B1, ROLLBACK_AT_MS))).toBeInstanceOf(SqliteStorageError)
      })
      // Restoring the damaged row brings back the whole state, orphan-side event and intent included.
      sql(path, `UPDATE events SET payload_json = '{"balance":"10","note":"hello"}' WHERE cursor = 1`)
      await withStore(path, async (store) => {
        expect(await run(store.getSnapshot())).toEqual(MINTED)
      })
    })
  })
})
