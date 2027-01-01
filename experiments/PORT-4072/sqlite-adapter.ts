/** Binds the production `SqliteSyncStore` (`@stax/services`) to the certificate vocabulary. */
import { Effect, Exit, Cause } from "effect"
import { GENESIS, type Concrete } from "./model.ts"
import type { Adapter, Outcome, Session } from "./explore.ts"

/** The part of `packages/services/src/sqlite-sync.ts` that the adapter calls. */
export interface SqliteSyncModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural binding to a module loaded by path
  readonly openSqliteSyncStore: (options: { path: string; genesisBlockHash?: string }) => any
}

const TABLES = ["sync_meta", "events", "block_checkpoints", "projection_rows", "pending_intents"]
const NOW = 1_700_000_000_000
const ACTOR = "actor"

/** `x` writes two keys. `y` rewrites one and deletes the other, so a bad rebuild leaves residue. */
const payloadOf = (op: string, pay: string): Record<string, unknown> =>
  pay === "x" ? { last: `${op}x`, shared: op, tag: pay } : { last: `${op}y`, shared: null, tag: pay }

function settle(effect: Effect.Effect<unknown, unknown>): Outcome {
  const exit = Effect.runSyncExit(effect)
  if (Exit.isSuccess(exit)) return { ok: true }
  const error = Cause.squash(exit.cause)
  const tag = (error as { readonly _tag?: unknown } | null)?._tag
  return { ok: false, error: typeof tag === "string" ? tag : `defect:${String(error)}` }
}

export function sqliteAdapter(module: SqliteSyncModule): Adapter {
  const open = (): Session => {
    const store = module.openSqliteSyncStore({ path: ":memory:", genesisBlockHash: GENESIS })
    const apply = (c: Concrete): Outcome => {
      switch (c.kind) {
        case "append":
          return settle(store.appendEvent({
            operationId: c.op, generation: c.generation, blockHeight: c.height, blockHash: c.block,
            actor: ACTOR, payload: payloadOf(c.op, c.pay), timestampMs: NOW,
          }))
        case "rollback":
          return settle(store.rollbackTo(c.height, c.block, NOW))
        case "intent":
          return settle(store.enqueueIntent({
            intentId: c.id, actor: ACTOR, actionType: "write", payload: { id: c.id }, createdAtMs: NOW,
          }))
      }
    }
    return {
      apply,
      observe: () => {
        const snap = Effect.runSync(store.getSnapshot() as Effect.Effect<any, unknown>)
        return {
          cursor: snap.meta.cursor,
          generation: snap.meta.generation,
          head: snap.meta.tipBlockHash,
          events: snap.events.map((e: any) => `${e.cursor}:${e.operationId}:${e.payload.tag}@${e.blockHash}`),
          intents: snap.pendingIntents.filter((i: any) => i.status === "pending").map((i: any) => i.intentId),
          projection: { ...snap.projection },
        }
      },
      // Reads every column of every table, including checkpoints that getSnapshot() leaves out.
      fingerprint: () => JSON.stringify(TABLES.map((t) => store.db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all())),
      restore: (fingerprint) => {
        const dump = JSON.parse(fingerprint) as ReadonlyArray<ReadonlyArray<Record<string, string | number | null>>>
        store.db.exec("BEGIN IMMEDIATE")
        TABLES.forEach((table, i) => {
          store.db.exec(`DELETE FROM ${table}`)
          for (const row of dump[i]!) {
            const columns = Object.keys(row)
            store.db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
              .run(...Object.values(row))
          }
        })
        store.db.exec("COMMIT")
      },
      close: () => store.close(),
    }
  }
  return {
    open,
    project: (state) => {
      const out: Record<string, unknown> = {}
      for (const e of state.events) {
        for (const [k, v] of Object.entries(payloadOf(e.op, e.pay))) {
          if (v === null) delete out[k]
          else out[k] = v
        }
      }
      return out
    },
    refusals: {
      staleGeneration: ["SyncFencingError", "InvalidPayloadError"],
      nonMonotonicCursor: ["SyncFencingError", "InvalidPayloadError"],
      payloadConflict: ["PayloadConflictError"],
      invalidRollbackTarget: ["SyncFencingError"],
    },
    waivers: [
      {
        id: "future-generation-refused",
        why: "Lean lets an append raise the generation. The store documents that only rollbackTo() may.",
        matches: (a, _s, o) => a.kind === "deliver" && a.gen === 1 && !o.ok && o.error === "SyncFencingError",
      },
      {
        id: "relocated-duplicate-refused",
        why: "Lean compares only the payload of a duplicate. The store also requires the same block.",
        matches: (a, _s, o) => a.kind === "relocate" && !o.ok && o.error === "PayloadConflictError",
      },
      {
        id: "duplicate-intent-idempotent",
        why: "Lean appends a repeated intent id twice. The store keeps one row per intent id.",
        matches: (a, s, o) => a.kind === "intent" && s.intents.includes(a.id) && o.ok,
      },
    ],
  }
}
