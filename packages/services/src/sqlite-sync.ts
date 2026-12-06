import { createHash } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { Data, Effect } from "effect"
import { SyncFencingError } from "@stax/core"

export const GENESIS_BLOCK_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000"

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"])

export class PayloadConflictError extends Data.TaggedError("PayloadConflictError")<{
  readonly operationId: string
  readonly existingPayloadJson: string
  readonly incomingPayloadJson: string
  readonly reason: string
}> {}

export class InvalidPayloadError extends Data.TaggedError("InvalidPayloadError")<{
  readonly reason: string
}> {}

export class IntentConfirmationMismatchError extends Data.TaggedError(
  "IntentConfirmationMismatchError",
)<{
  readonly intentId: string
  readonly actor: string
  readonly actionHash: string
  readonly reason: string
}> {}

export class SqliteStorageError extends Data.TaggedError("SqliteStorageError")<{
  readonly operation: string
  readonly reason: string
}> {}

export type SqliteSyncError =
  | PayloadConflictError
  | InvalidPayloadError
  | IntentConfirmationMismatchError
  | SyncFencingError
  | SqliteStorageError

export interface SyncMetaRecord {
  readonly cursor: number
  readonly generation: number
  readonly tipBlockHeight: number
  readonly tipBlockHash: string
  readonly genesisHash: string
  readonly updatedAtMs: number
}

export interface BlockCheckpointRecord {
  readonly blockHeight: number
  readonly blockHash: string
  readonly parentHash: string
}

export interface PersistedSyncEvent {
  readonly cursor: number
  readonly operationId: string
  readonly generation: number
  readonly blockHeight: number
  readonly blockHash: string
  readonly actor: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly timestampMs: number
}

export interface SqliteAppendEventInput {
  readonly operationId: string
  readonly generation: number
  readonly blockHeight: number
  readonly blockHash: string
  readonly parentHash?: string
  readonly actor: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly timestampMs: number
  readonly confirmsIntentId?: string
  readonly confirmsActionHash?: string
}

export interface SqliteAppendResult {
  readonly applied: boolean
  readonly duplicate: boolean
  readonly meta: SyncMetaRecord
  readonly event: PersistedSyncEvent
}

export type PendingIntentStatus = "pending" | "confirmed" | "cancelled"

export interface PendingIntentInput {
  readonly intentId: string
  readonly actor: string
  readonly actionType: string
  readonly actionHash?: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAtMs: number
}

export interface PendingIntentRecord {
  readonly intentId: string
  readonly actor: string
  readonly actionType: string
  readonly actionHash: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly createdAtMs: number
  readonly status: PendingIntentStatus
  readonly confirmedOperationId?: string
}

export interface ReorgRollbackResult {
  readonly rolledBackCount: number
  readonly newGeneration: number
  readonly newCursor: number
  readonly tipBlockHeight: number
  readonly tipBlockHash: string
  readonly preservedPendingIntentsCount: number
}

export interface SqliteSyncSnapshot {
  readonly meta: SyncMetaRecord
  readonly projection: Readonly<Record<string, unknown>>
  readonly events: ReadonlyArray<PersistedSyncEvent>
  readonly pendingIntents: ReadonlyArray<PendingIntentRecord>
}

export interface SqliteSyncStoreOptions {
  readonly path: string
  readonly genesisBlockHash?: string
}

/**
 * Validates and deterministically serializes JSON-only values with sorted object keys.
 * Rejects non-JSON values (`NaN`, `Infinity`, `-Infinity`, `undefined`, functions, symbols,
 * bigints, non-plain objects) and prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
export function stableStringify(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null) return "null"
  const t = typeof value
  if (t === "boolean" || t === "string") {
    return JSON.stringify(value)
  }
  if (t === "number") {
    if (!Number.isFinite(value)) {
      throw new InvalidPayloadError({
        reason: `Non-finite numeric value "${String(value)}" is forbidden in canonical JSON payload`,
      })
    }
    return JSON.stringify(value)
  }
  if (t !== "object") {
    throw new InvalidPayloadError({
      reason: `Non-JSON value of type "${t}" is forbidden in canonical JSON payload`,
    })
  }

  const obj = value as object
  if (seen.has(obj)) {
    throw new InvalidPayloadError({
      reason: "Circular reference is forbidden in canonical JSON payload",
    })
  }
  seen.add(obj)

  try {
    if (Array.isArray(obj)) {
      const items: Array<string> = []
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) {
          throw new InvalidPayloadError({
            reason: `Sparse array hole (undefined) at index ${i} is forbidden in canonical JSON payload`,
          })
        }
        items.push(stableStringify(obj[i], seen))
      }
      return `[${items.join(",")}]`
    }

    const proto = Object.getPrototypeOf(obj)
    if (proto !== null && proto !== Object.prototype) {
      throw new InvalidPayloadError({
        reason: "Non-plain object or modified prototype is forbidden in canonical JSON payload",
      })
    }

    const record = obj as Record<string, unknown>
    const keys = Object.getOwnPropertyNames(record).sort()
    const entries: Array<string> = []
    for (const k of keys) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) {
        throw new InvalidPayloadError({
          reason: `Forbidden prototype key "${k}" rejected in canonical JSON payload`,
        })
      }
      const v = record[k]
      if (v === undefined) {
        throw new InvalidPayloadError({
          reason: `Undefined value for key "${k}" is forbidden in canonical JSON payload`,
        })
      }
      entries.push(`${JSON.stringify(k)}:${stableStringify(v, seen)}`)
    }
    return `{${entries.join(",")}}`
  } finally {
    seen.delete(obj)
  }
}

function validateAndCanonicalizeObjectPayload(payload: Readonly<Record<string, unknown>>): string {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new InvalidPayloadError({
      reason: "Event/intent payload must be a plain JSON object",
    })
  }
  return stableStringify(payload)
}

function toNullProtoJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => toNullProtoJsonValue(item))
  }
  const out = Object.create(null) as Record<string, unknown>
  for (const k of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) {
      throw new InvalidPayloadError({
        reason: `Forbidden prototype key "${k}" found in stored JSON payload`,
      })
    }
    out[k] = toNullProtoJsonValue((value as Record<string, unknown>)[k])
  }
  return out
}

function safeParseJsonValue(rawJson: string): unknown {
  return toNullProtoJsonValue(JSON.parse(rawJson))
}

function safeParseJsonObject(rawJson: string): Record<string, unknown> {
  const parsed = safeParseJsonValue(rawJson)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidPayloadError({
      reason: "Expected JSON object payload",
    })
  }
  return parsed as Record<string, unknown>
}

/**
 * Deterministic SHA-256 hash binding an intent's `(actionType, canonicalPayload)`
 * so confirmation cannot bind to an unrelated actor or action.
 */
export function computeIntentActionHash(
  actionType: string,
  payload: Readonly<Record<string, unknown>> | string,
): string {
  const payloadJson =
    typeof payload === "string" ? payload : validateAndCanonicalizeObjectPayload(payload)
  const canonical = JSON.stringify(["stax:intent-action:v1", actionType, payloadJson])
  return `0x${createHash("sha256").update(canonical, "utf8").digest("hex")}`
}

/**
 * Pure reference fold from genesis over a sequence of canonical events.
 * Key values set to `null` act as explicit tombstones deleting the projection row.
 * Uses a null-prototype map (`Object.create(null)`) for prototype-pollution safety.
 */
export function foldEventsFromGenesis(
  events: ReadonlyArray<PersistedSyncEvent>,
): Readonly<Record<string, unknown>> {
  const acc = Object.create(null) as Record<string, unknown>
  for (const event of events) {
    for (const k of Object.getOwnPropertyNames(event.payload)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) {
        throw new InvalidPayloadError({
          reason: `Forbidden prototype key "${k}" in event payload`,
        })
      }
      const v = event.payload[k]
      if (v === null) {
        delete acc[k]
      } else {
        acc[k] = v
      }
    }
  }
  return acc
}

interface RawMetaRow {
  cursor: number
  generation: number
  tip_block_height: number
  tip_block_hash: string
  genesis_hash: string
  updated_at_ms: number
}

interface RawEventRow {
  cursor: number
  operation_id: string
  generation: number
  block_height: number
  block_hash: string
  actor: string
  payload_json: string
  timestamp_ms: number
}

interface RawProjectionRow {
  row_key: string
  value_json: string
}

interface RawIntentRow {
  intent_id: string
  actor: string
  action_type: string
  action_hash: string
  payload_json: string
  created_at_ms: number
  status: string
  confirmed_operation_id: string | null
}

interface RawCheckpointRow {
  block_height: number
  block_hash: string
  parent_hash: string
}

/**
 * Real `node:sqlite` (`DatabaseSync`) persistent event-sourced local-first sync store
 * with atomic `BEGIN IMMEDIATE ... COMMIT` transactions across:
 *   (events, projection_rows, sync_meta, block_checkpoints, pending_intents)
 * strict generation fencing (`input.generation === meta.generation`, bumped ONLY by `rollbackTo`),
 * actor+action-bound intent confirmation, and header-chain / genesis verified `rollbackTo`.
 */
export class SqliteSyncStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: SqliteSyncStoreOptions) {
    this.db = new DatabaseSync(options.path)
    const genesisHash = options.genesisBlockHash ?? GENESIS_BLOCK_HASH

    this.db.exec("PRAGMA busy_timeout = 5000;")
    if (options.path !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;")
      this.db.exec("PRAGMA synchronous = FULL;")
    }
    this.db.exec("PRAGMA foreign_keys = ON;")

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cursor INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        tip_block_height INTEGER NOT NULL,
        tip_block_hash TEXT NOT NULL,
        genesis_hash TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS block_checkpoints (
        block_height INTEGER PRIMARY KEY,
        block_hash TEXT NOT NULL,
        parent_hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        cursor INTEGER PRIMARY KEY,
        operation_id TEXT NOT NULL UNIQUE,
        generation INTEGER NOT NULL,
        block_height INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_block_height ON events(block_height);

      CREATE TABLE IF NOT EXISTS projection_rows (
        row_key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_cursor INTEGER NOT NULL,
        updated_block_height INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_intents (
        intent_id TEXT PRIMARY KEY,
        actor TEXT NOT NULL,
        action_type TEXT NOT NULL,
        action_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        confirmed_operation_id TEXT
      );
    `)

    this.db
      .prepare(
        `INSERT OR IGNORE INTO sync_meta (id, cursor, generation, tip_block_height, tip_block_hash, genesis_hash, updated_at_ms)
         VALUES (1, 0, 1, 0, ?, ?, 0)`,
      )
      .run(genesisHash, genesisHash)

    this.db
      .prepare(
        `INSERT OR IGNORE INTO block_checkpoints (block_height, block_hash, parent_hash)
         VALUES (0, ?, ?)`,
      )
      .run(genesisHash, genesisHash)

    if (options.genesisBlockHash !== undefined) {
      const meta = this.readMetaRaw()
      if (meta.genesisHash !== options.genesisBlockHash) {
        this.closed = true
        this.db.close()
        throw new SqliteStorageError({
          operation: "open",
          reason: `Genesis block hash mismatch: store has ${meta.genesisHash}, requested ${options.genesisBlockHash}`,
        })
      }
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new SqliteStorageError({ operation: "db", reason: "SqliteSyncStore is closed" })
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.ensureOpen()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (err) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // Ignore rollback failure if transaction was never active
      }
      throw err
    }
  }

  private readMetaRaw(): SyncMetaRecord {
    const row = this.db
      .prepare(
        "SELECT cursor, generation, tip_block_height, tip_block_hash, genesis_hash, updated_at_ms FROM sync_meta WHERE id = 1",
      )
      .get() as RawMetaRow | undefined
    if (!row) {
      throw new SqliteStorageError({ operation: "readMeta", reason: "Missing sync_meta singleton row" })
    }
    return {
      cursor: Number(row.cursor),
      generation: Number(row.generation),
      tipBlockHeight: Number(row.tip_block_height),
      tipBlockHash: String(row.tip_block_hash),
      genesisHash: String(row.genesis_hash),
      updatedAtMs: Number(row.updated_at_ms),
    }
  }

  private mapEventRow(row: RawEventRow): PersistedSyncEvent {
    return {
      cursor: Number(row.cursor),
      operationId: String(row.operation_id),
      generation: Number(row.generation),
      blockHeight: Number(row.block_height),
      blockHash: String(row.block_hash),
      actor: String(row.actor),
      payload: safeParseJsonObject(String(row.payload_json)),
      timestampMs: Number(row.timestamp_ms),
    }
  }

  private mapIntentRow(row: RawIntentRow): PendingIntentRecord {
    return {
      intentId: String(row.intent_id),
      actor: String(row.actor),
      actionType: String(row.action_type),
      actionHash: String(row.action_hash),
      payload: safeParseJsonObject(String(row.payload_json)),
      createdAtMs: Number(row.created_at_ms),
      status: String(row.status) as PendingIntentStatus,
      ...(row.confirmed_operation_id !== null
        ? { confirmedOperationId: String(row.confirmed_operation_id) }
        : {}),
    }
  }

  private readAllEventsRaw(): Array<PersistedSyncEvent> {
    const rows = this.db
      .prepare(
        "SELECT cursor, operation_id, generation, block_height, block_hash, actor, payload_json, timestamp_ms FROM events ORDER BY cursor ASC",
      )
      .all() as unknown as Array<RawEventRow>
    return rows.map((r) => this.mapEventRow(r))
  }

  private readProjectionRaw(): Record<string, unknown> {
    const rows = this.db
      .prepare("SELECT row_key, value_json FROM projection_rows ORDER BY row_key ASC")
      .all() as unknown as Array<RawProjectionRow>
    const out = Object.create(null) as Record<string, unknown>
    for (const row of rows) {
      const key = String(row.row_key)
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new InvalidPayloadError({
          reason: `Forbidden prototype key "${key}" found in projection_rows`,
        })
      }
      out[key] = safeParseJsonValue(String(row.value_json))
    }
    return out
  }

  private readIntentsRaw(): Array<PendingIntentRecord> {
    const rows = this.db
      .prepare(
        "SELECT intent_id, actor, action_type, action_hash, payload_json, created_at_ms, status, confirmed_operation_id FROM pending_intents ORDER BY created_at_ms ASC, intent_id ASC",
      )
      .all() as unknown as Array<RawIntentRow>
    return rows.map((r) => this.mapIntentRow(r))
  }

  private applyPayloadToProjectionTable(
    canonicalPayload: Readonly<Record<string, unknown>>,
    cursor: number,
    blockHeight: number,
  ): void {
    const upsert = this.db.prepare(
      `INSERT INTO projection_rows (row_key, value_json, updated_cursor, updated_block_height)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(row_key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_cursor = excluded.updated_cursor,
         updated_block_height = excluded.updated_block_height`,
    )
    const del = this.db.prepare("DELETE FROM projection_rows WHERE row_key = ?")

    for (const k of Object.getOwnPropertyNames(canonicalPayload)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) {
        throw new InvalidPayloadError({
          reason: `Forbidden prototype key "${k}" rejected during projection update`,
        })
      }
      const v = canonicalPayload[k]
      if (v === null) {
        del.run(k)
      } else {
        upsert.run(k, stableStringify(v), cursor, blockHeight)
      }
    }
  }

  /**
   * Atomically appends an event and updates `events`, `projection_rows`, `block_checkpoints`,
   * `sync_meta`, and optional actor+action-bound `pending_intents` confirmation in a single
   * `BEGIN IMMEDIATE ... COMMIT` transaction.
   *
   * - Enforces STRICT generation equality (`input.generation === meta.generation`) BEFORE duplicate checks.
   * - Only `rollbackTo()` may advance `generation`.
   * - Duplicate `operationId` must match canonical payload, `blockHeight`, AND `blockHash`, else `PayloadConflictError`.
   * - Validates optional `parentHash` links against canonical tip / recorded checkpoint parent.
   * - Applies `JSON.parse(canonicalPayloadJson)` to live projection for unconditional replay parity.
   * - Intent confirmation requires exact `(intent_id, 'pending', actor, action_hash)` match with `changes === 1`.
   */
  appendEvent(input: SqliteAppendEventInput): Effect.Effect<SqliteAppendResult, SqliteSyncError> {
    return Effect.try({
      try: () =>
        this.withImmediateTx(() => {
          if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
            throw new InvalidPayloadError({
              reason: `Invalid generation: expected positive safe integer, got ${String(input.generation)}`,
            })
          }
          if (!Number.isSafeInteger(input.blockHeight) || input.blockHeight < 1) {
            throw new InvalidPayloadError({
              reason: `Invalid blockHeight: expected positive safe integer, got ${String(input.blockHeight)}`,
            })
          }
          if (!Number.isSafeInteger(input.timestampMs) || input.timestampMs < 0) {
            throw new InvalidPayloadError({
              reason: `Invalid timestampMs: expected non-negative safe integer, got ${String(input.timestampMs)}`,
            })
          }
          if (typeof input.operationId !== "string" || input.operationId.length === 0) {
            throw new InvalidPayloadError({ reason: "operationId must be a non-empty string" })
          }
          if (typeof input.blockHash !== "string" || input.blockHash.length === 0) {
            throw new InvalidPayloadError({ reason: "blockHash must be a non-empty string" })
          }
          if (typeof input.actor !== "string" || input.actor.length === 0) {
            throw new InvalidPayloadError({ reason: "actor must be a non-empty string" })
          }

          // Fable M2: reject non-JSON values & prototype pollution keys up front
          const incomingPayloadJson = validateAndCanonicalizeObjectPayload(input.payload)
          const canonicalPayload = safeParseJsonObject(incomingPayloadJson)

          const meta = this.readMetaRaw()

          // Fable M1: STRICT generation equality check BEFORE duplicate detection
          if (input.generation !== meta.generation) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: input.generation,
              expectedCursor: meta.cursor + 1,
              actualCursor: meta.cursor + 1,
              reason:
                input.generation < meta.generation
                  ? `Stale generation ${input.generation} < current generation ${meta.generation}`
                  : `Future generation ${input.generation} !== current generation ${meta.generation}; only rollbackTo() may bump generation`,
            })
          }

          // Duplicate operationId check verifying payload, blockHeight, AND blockHash
          const existing = this.db
            .prepare(
              "SELECT cursor, operation_id, generation, block_height, block_hash, actor, payload_json, timestamp_ms FROM events WHERE operation_id = ?",
            )
            .get(input.operationId) as RawEventRow | undefined

          if (existing !== undefined) {
            const payloadMatches = String(existing.payload_json) === incomingPayloadJson
            const heightMatches = Number(existing.block_height) === input.blockHeight
            const hashMatches = String(existing.block_hash) === input.blockHash
            if (!payloadMatches || !heightMatches || !hashMatches) {
              throw new PayloadConflictError({
                operationId: input.operationId,
                existingPayloadJson: String(existing.payload_json),
                incomingPayloadJson,
                reason: !payloadMatches
                  ? `Conflicting payload for duplicate operationId "${input.operationId}"`
                  : !heightMatches
                    ? `Conflicting blockHeight (${input.blockHeight} !== ${Number(existing.block_height)}) for duplicate operationId "${input.operationId}"`
                    : `Conflicting blockHash (${input.blockHash} !== ${String(existing.block_hash)}) for duplicate operationId "${input.operationId}"`,
              })
            }
            return {
              applied: false,
              duplicate: true,
              meta,
              event: this.mapEventRow(existing),
            }
          }

          if (input.blockHeight < meta.tipBlockHeight) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: input.generation,
              expectedCursor: meta.cursor + 1,
              actualCursor: meta.cursor + 1,
              reason: `Regressive blockHeight ${input.blockHeight} < tip ${meta.tipBlockHeight}; call rollbackTo() for chain reorg`,
            })
          }

          if (
            input.blockHeight === meta.tipBlockHeight &&
            meta.tipBlockHeight > 0 &&
            input.blockHash !== meta.tipBlockHash
          ) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: input.generation,
              expectedCursor: meta.cursor + 1,
              actualCursor: meta.cursor + 1,
              reason: `Conflicting blockHash at height ${input.blockHeight}; call rollbackTo() before switching forks`,
            })
          }

          // Astra M6 + Fable H4: Header-chain linkage & block_checkpoints maintenance
          const existingCheckpoint = this.db
            .prepare("SELECT block_height, block_hash, parent_hash FROM block_checkpoints WHERE block_height = ?")
            .get(input.blockHeight) as RawCheckpointRow | undefined

          if (input.blockHeight > meta.tipBlockHeight) {
            // The recorded checkpoints form one linear chain. Its newest entry is the header a
            // new block must link to. That entry is the event tip unless empty-block checkpoints
            // were recorded above it with recordBlockCheckpoint().
            const head = this.db
              .prepare(
                "SELECT block_height, block_hash, parent_hash FROM block_checkpoints ORDER BY block_height DESC LIMIT 1",
              )
              .get() as RawCheckpointRow | undefined
            const headHeight = head !== undefined ? Number(head.block_height) : meta.tipBlockHeight
            const headHash = head !== undefined ? String(head.block_hash) : meta.tipBlockHash

            if (input.blockHeight > headHeight) {
              if (input.parentHash !== undefined && input.parentHash !== headHash) {
                throw new SyncFencingError({
                  expectedGeneration: meta.generation,
                  actualGeneration: input.generation,
                  expectedCursor: meta.cursor + 1,
                  actualCursor: meta.cursor + 1,
                  reason: `parentHash ${input.parentHash} does not link to canonical tip ${headHash}`,
                })
              }
              this.db
                .prepare(
                  `INSERT INTO block_checkpoints (block_height, block_hash, parent_hash)
                   VALUES (?, ?, ?)`,
                )
                .run(input.blockHeight, input.blockHash, headHash)
            } else {
              // At or below the newest recorded header. Only a block that IS a recorded checkpoint
              // is on the chain. Linking past recorded checkpoints to an older block would fork
              // away from them and leave rollbackTo() able to adopt a header from the other branch.
              if (existingCheckpoint === undefined) {
                throw new SyncFencingError({
                  expectedGeneration: meta.generation,
                  actualGeneration: input.generation,
                  expectedCursor: meta.cursor + 1,
                  actualCursor: meta.cursor + 1,
                  reason: `Cannot append unverifiable blockHeight ${input.blockHeight} at or below recorded checkpoint height ${headHeight}`,
                })
              }
              if (
                String(existingCheckpoint.block_hash) !== input.blockHash ||
                (input.parentHash !== undefined &&
                  String(existingCheckpoint.parent_hash) !== input.parentHash)
              ) {
                throw new SyncFencingError({
                  expectedGeneration: meta.generation,
                  actualGeneration: input.generation,
                  expectedCursor: meta.cursor + 1,
                  actualCursor: meta.cursor + 1,
                  reason: `Conflicting block_checkpoint at height ${input.blockHeight}`,
                })
              }
            }
          } else {
            // Same block height as current tip
            if (existingCheckpoint !== undefined) {
              if (String(existingCheckpoint.block_hash) !== input.blockHash) {
                throw new SyncFencingError({
                  expectedGeneration: meta.generation,
                  actualGeneration: input.generation,
                  expectedCursor: meta.cursor + 1,
                  actualCursor: meta.cursor + 1,
                  reason: `Conflicting blockHash at height ${input.blockHeight}`,
                })
              }
              if (
                input.parentHash !== undefined &&
                String(existingCheckpoint.parent_hash) !== input.parentHash
              ) {
                throw new SyncFencingError({
                  expectedGeneration: meta.generation,
                  actualGeneration: input.generation,
                  expectedCursor: meta.cursor + 1,
                  actualCursor: meta.cursor + 1,
                  reason: `parentHash ${input.parentHash} does not match recorded parent ${String(existingCheckpoint.parent_hash)} at height ${input.blockHeight}`,
                })
              }
            }
          }

          const nextCursor = meta.cursor + 1
          const nextGeneration = meta.generation

          this.db
            .prepare(
              `INSERT INTO events (cursor, operation_id, generation, block_height, block_hash, actor, payload_json, timestamp_ms)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              nextCursor,
              input.operationId,
              nextGeneration,
              input.blockHeight,
              input.blockHash,
              input.actor,
              incomingPayloadJson,
              input.timestampMs,
            )

          // Fable M2: apply canonical parsed JSON object so live === replay unconditionally
          this.applyPayloadToProjectionTable(canonicalPayload, nextCursor, input.blockHeight)

          // Astra M5: actor + action_hash bound intent confirmation requiring exact changes === 1
          if (input.confirmsIntentId !== undefined) {
            const actionHash = input.confirmsActionHash ?? ""
            if (actionHash.length === 0) {
              throw new IntentConfirmationMismatchError({
                intentId: input.confirmsIntentId,
                actor: input.actor,
                actionHash,
                reason: "Intent confirmation requires non-empty confirmsActionHash bound to pending intent",
              })
            }
            const updateResult = this.db
              .prepare(
                `UPDATE pending_intents
                 SET status = 'confirmed', confirmed_operation_id = ?
                 WHERE intent_id = ? AND status = 'pending' AND actor = ? AND action_hash = ?`,
              )
              .run(input.operationId, input.confirmsIntentId, input.actor, actionHash)

            if (Number(updateResult.changes) !== 1) {
              throw new IntentConfirmationMismatchError({
                intentId: input.confirmsIntentId,
                actor: input.actor,
                actionHash,
                reason: `Intent confirmation failed: expected 1 matching pending intent for (intentId, actor, actionHash), matched ${String(updateResult.changes)}`,
              })
            }
          }

          this.db
            .prepare(
              `UPDATE sync_meta
               SET cursor = ?, generation = ?, tip_block_height = ?, tip_block_hash = ?, updated_at_ms = ?
               WHERE id = 1`,
            )
            .run(nextCursor, nextGeneration, input.blockHeight, input.blockHash, input.timestampMs)

          const nextMeta: SyncMetaRecord = {
            cursor: nextCursor,
            generation: nextGeneration,
            tipBlockHeight: input.blockHeight,
            tipBlockHash: input.blockHash,
            genesisHash: meta.genesisHash,
            updatedAtMs: input.timestampMs,
          }

          const persisted: PersistedSyncEvent = {
            cursor: nextCursor,
            operationId: input.operationId,
            generation: nextGeneration,
            blockHeight: input.blockHeight,
            blockHash: input.blockHash,
            actor: input.actor,
            payload: canonicalPayload,
            timestampMs: input.timestampMs,
          }

          return {
            applied: true,
            duplicate: false,
            meta: nextMeta,
            event: persisted,
          }
        }),
      catch: (err) => {
        if (
          err instanceof PayloadConflictError ||
          err instanceof InvalidPayloadError ||
          err instanceof IntentConfirmationMismatchError ||
          err instanceof SyncFencingError ||
          err instanceof SqliteStorageError
        ) {
          return err
        }
        return new SqliteStorageError({
          operation: "appendEvent",
          reason: err instanceof Error ? err.message : String(err),
        })
      },
    })
  }

  /**
   * Atomically persists a pending user intent bound to `(intentId, actor, actionHash)`
   * so it survives crashes and chain reorg rollbacks and cannot be confirmed by another actor or action.
   */
  enqueueIntent(
    input: PendingIntentInput,
  ): Effect.Effect<PendingIntentRecord, PayloadConflictError | InvalidPayloadError | SqliteStorageError> {
    return Effect.try({
      try: () =>
        this.withImmediateTx(() => {
          if (!Number.isSafeInteger(input.createdAtMs) || input.createdAtMs < 0) {
            throw new InvalidPayloadError({
              reason: `Invalid createdAtMs: expected non-negative safe integer, got ${String(input.createdAtMs)}`,
            })
          }
          if (typeof input.intentId !== "string" || input.intentId.length === 0) {
            throw new InvalidPayloadError({ reason: "intentId must be a non-empty string" })
          }
          if (typeof input.actor !== "string" || input.actor.length === 0) {
            throw new InvalidPayloadError({ reason: "actor must be a non-empty string" })
          }
          if (typeof input.actionType !== "string" || input.actionType.length === 0) {
            throw new InvalidPayloadError({ reason: "actionType must be a non-empty string" })
          }

          const payloadJson = validateAndCanonicalizeObjectPayload(input.payload)
          const actionHash =
            input.actionHash !== undefined && input.actionHash.length > 0
              ? input.actionHash
              : computeIntentActionHash(input.actionType, payloadJson)

          const existing = this.db
            .prepare(
              "SELECT intent_id, actor, action_type, action_hash, payload_json, created_at_ms, status, confirmed_operation_id FROM pending_intents WHERE intent_id = ?",
            )
            .get(input.intentId) as RawIntentRow | undefined

          if (existing !== undefined) {
            if (
              String(existing.payload_json) !== payloadJson ||
              String(existing.actor) !== input.actor ||
              String(existing.action_type) !== input.actionType ||
              String(existing.action_hash) !== actionHash
            ) {
              throw new PayloadConflictError({
                operationId: input.intentId,
                existingPayloadJson: String(existing.payload_json),
                incomingPayloadJson: payloadJson,
                reason: `Conflicting payload/actor/actionHash for duplicate intentId "${input.intentId}"`,
              })
            }
            return this.mapIntentRow(existing)
          }

          this.db
            .prepare(
              `INSERT INTO pending_intents (intent_id, actor, action_type, action_hash, payload_json, created_at_ms, status, confirmed_operation_id)
               VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL)`,
            )
            .run(
              input.intentId,
              input.actor,
              input.actionType,
              actionHash,
              payloadJson,
              input.createdAtMs,
            )

          return {
            intentId: input.intentId,
            actor: input.actor,
            actionType: input.actionType,
            actionHash,
            payload: safeParseJsonObject(payloadJson),
            createdAtMs: input.createdAtMs,
            status: "pending" as const,
          }
        }),
      catch: (err) => {
        if (
          err instanceof PayloadConflictError ||
          err instanceof InvalidPayloadError ||
          err instanceof SqliteStorageError
        ) {
          return err
        }
        return new SqliteStorageError({
          operation: "enqueueIntent",
          reason: err instanceof Error ? err.message : String(err),
        })
      },
    })
  }

  /**
   * Records a verified header checkpoint for a block height (including empty blocks without events)
   * so `rollbackTo()` can verify sparse ancestor heights against the header chain.
   * Accepts only an exact replay of a recorded checkpoint or a new height above the latest
   * checkpoint whose `parentHash` links to it. Any other height is refused.
   */
  recordBlockCheckpoint(
    checkpoint: BlockCheckpointRecord,
  ): Effect.Effect<BlockCheckpointRecord, SyncFencingError | InvalidPayloadError | SqliteStorageError> {
    return Effect.try({
      try: () =>
        this.withImmediateTx(() => {
          if (!Number.isSafeInteger(checkpoint.blockHeight) || checkpoint.blockHeight < 1) {
            throw new InvalidPayloadError({
              reason: `Invalid checkpoint blockHeight: ${String(checkpoint.blockHeight)}`,
            })
          }
          if (!checkpoint.blockHash || !checkpoint.parentHash) {
            throw new InvalidPayloadError({
              reason: "Checkpoint blockHash and parentHash must be non-empty strings",
            })
          }

          const existing = this.db
            .prepare("SELECT block_height, block_hash, parent_hash FROM block_checkpoints WHERE block_height = ?")
            .get(checkpoint.blockHeight) as RawCheckpointRow | undefined

          if (existing !== undefined) {
            if (
              String(existing.block_hash) !== checkpoint.blockHash ||
              String(existing.parent_hash) !== checkpoint.parentHash
            ) {
              throw new SyncFencingError({
                expectedGeneration: this.readMetaRaw().generation,
                actualGeneration: this.readMetaRaw().generation,
                expectedCursor: this.readMetaRaw().cursor,
                actualCursor: this.readMetaRaw().cursor,
                reason: `Conflicting block_checkpoint at height ${checkpoint.blockHeight}`,
              })
            }
            return checkpoint
          }

          const latest = this.db
            .prepare(
              "SELECT block_height, block_hash, parent_hash FROM block_checkpoints ORDER BY block_height DESC LIMIT 1",
            )
            .get() as RawCheckpointRow | undefined
          const meta = this.readMetaRaw()
          // Checkpoints form a sparse chain: each one links to the checkpoint recorded before it.
          // A new height below the latest checkpoint has no link that this store can verify, so
          // accepting it would let `rollbackTo()` adopt an unverified header as canonical ancestor.
          if (latest !== undefined && checkpoint.blockHeight < Number(latest.block_height)) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: meta.generation,
              expectedCursor: meta.cursor,
              actualCursor: meta.cursor,
              reason: `Cannot record unverifiable checkpoint at height ${checkpoint.blockHeight} below latest checkpoint height ${Number(latest.block_height)}`,
            })
          }
          if (
            latest !== undefined &&
            checkpoint.blockHeight > Number(latest.block_height) &&
            checkpoint.parentHash !== String(latest.block_hash)
          ) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: meta.generation,
              expectedCursor: meta.cursor,
              actualCursor: meta.cursor,
              reason: `Checkpoint parentHash ${checkpoint.parentHash} does not link to latest checkpoint ${String(latest.block_hash)}`,
            })
          }

          this.db
            .prepare(
              `INSERT INTO block_checkpoints (block_height, block_hash, parent_hash)
               VALUES (?, ?, ?)`,
            )
            .run(checkpoint.blockHeight, checkpoint.blockHash, checkpoint.parentHash)

          return checkpoint
        }),
      catch: (err) => {
        if (
          err instanceof SyncFencingError ||
          err instanceof InvalidPayloadError ||
          err instanceof SqliteStorageError
        ) {
          return err
        }
        return new SqliteStorageError({
          operation: "recordBlockCheckpoint",
          reason: err instanceof Error ? err.message : String(err),
        })
      },
    })
  }

  /**
   * Atomically rewinds canonical chain state to `(ancestorBlockHeight, ancestorBlockHash)`:
   * 1. Verifies height `0` strictly against `sync_meta.genesis_hash`.
   * 2. Verifies `ancestorBlockHeight > 0` strictly against `block_checkpoints` or retained `events`
   *    (rejects unverified sparse heights!).
   * 3. Deletes all canonical events and checkpoints strictly above `ancestorBlockHeight`.
   * 4. Restores any intents whose confirming event was rolled back to `"pending"` and
   *    preserves EVERY pending user intent untouched.
   * 5. Rebuilds `projection_rows` deterministically from genesis so replayed state strictly
   *    equals a fresh fold from genesis.
   * 6. Increments `sync_meta.generation` (the ONLY operation allowed to bump generation).
   */
  rollbackTo(
    ancestorBlockHeight: number,
    ancestorBlockHash: string,
    nowMs?: number,
  ): Effect.Effect<ReorgRollbackResult, SyncFencingError | SqliteStorageError> {
    return Effect.try({
      try: () =>
        this.withImmediateTx(() => {
          const meta = this.readMetaRaw()
          if (
            !Number.isSafeInteger(ancestorBlockHeight) ||
            ancestorBlockHeight < 0 ||
            ancestorBlockHeight > meta.tipBlockHeight
          ) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: meta.generation,
              expectedCursor: meta.cursor,
              actualCursor: meta.cursor,
              reason: `Invalid rollback height ${String(ancestorBlockHeight)} (current tip is ${meta.tipBlockHeight})`,
            })
          }

          if (ancestorBlockHeight === 0) {
            if (ancestorBlockHash !== meta.genesisHash) {
              throw new SyncFencingError({
                expectedGeneration: meta.generation,
                actualGeneration: meta.generation,
                expectedCursor: meta.cursor,
                actualCursor: meta.cursor,
                reason: `Genesis blockHash mismatch on rollback to height 0: expected ${meta.genesisHash}, got ${ancestorBlockHash}`,
              })
            }
          } else {
            const checkpoint = this.db
              .prepare("SELECT block_height, block_hash, parent_hash FROM block_checkpoints WHERE block_height = ?")
              .get(ancestorBlockHeight) as RawCheckpointRow | undefined
            const atAncestorEvent = this.db
              .prepare("SELECT block_hash FROM events WHERE block_height = ? LIMIT 1")
              .get(ancestorBlockHeight) as { block_hash: string } | undefined

            if (checkpoint === undefined && atAncestorEvent === undefined) {
              throw new SyncFencingError({
                expectedGeneration: meta.generation,
                actualGeneration: meta.generation,
                expectedCursor: meta.cursor,
                actualCursor: meta.cursor,
                reason: `Cannot rollback to unverified sparse height ${ancestorBlockHeight}: no recorded block checkpoint or retained event exists`,
              })
            }
            if (checkpoint !== undefined && String(checkpoint.block_hash) !== ancestorBlockHash) {
              throw new SyncFencingError({
                expectedGeneration: meta.generation,
                actualGeneration: meta.generation,
                expectedCursor: meta.cursor,
                actualCursor: meta.cursor,
                reason: `Ancestor blockHash mismatch against block_checkpoints at height ${ancestorBlockHeight}`,
              })
            }
            if (
              atAncestorEvent !== undefined &&
              String(atAncestorEvent.block_hash) !== ancestorBlockHash
            ) {
              throw new SyncFencingError({
                expectedGeneration: meta.generation,
                actualGeneration: meta.generation,
                expectedCursor: meta.cursor,
                actualCursor: meta.cursor,
                reason: `Ancestor blockHash mismatch against retained events at height ${ancestorBlockHeight}`,
              })
            }
          }

          const orphaned = this.db
            .prepare("SELECT operation_id FROM events WHERE block_height > ?")
            .all(ancestorBlockHeight) as unknown as Array<{ operation_id: string }>

          const rolledBackCount = orphaned.length

          // Restore any intents confirmed by orphaned events back to pending
          if (orphaned.length > 0) {
            const restoreStmt = this.db.prepare(
              `UPDATE pending_intents
               SET status = 'pending', confirmed_operation_id = NULL
               WHERE confirmed_operation_id = ?`,
            )
            for (const row of orphaned) {
              restoreStmt.run(String(row.operation_id))
            }
          }

          // Delete orphaned events and checkpoints above ancestorBlockHeight
          this.db.prepare("DELETE FROM events WHERE block_height > ?").run(ancestorBlockHeight)
          this.db
            .prepare("DELETE FROM block_checkpoints WHERE block_height > ?")
            .run(ancestorBlockHeight)

          // Rebuild canonical projection_rows deterministically from remaining genesis log
          this.db.exec("DELETE FROM projection_rows")
          const remainingEvents = this.readAllEventsRaw()
          for (const ev of remainingEvents) {
            this.applyPayloadToProjectionTable(ev.payload, ev.cursor, ev.blockHeight)
          }

          const newCursor =
            remainingEvents.length > 0 ? remainingEvents[remainingEvents.length - 1]!.cursor : 0
          const newGeneration = meta.generation + 1
          const updatedAt = nowMs ?? Date.now()
          if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
            throw new SyncFencingError({
              expectedGeneration: meta.generation,
              actualGeneration: meta.generation,
              expectedCursor: meta.cursor,
              actualCursor: meta.cursor,
              reason: `Invalid rollback timestamp nowMs: ${String(updatedAt)}`,
            })
          }

          this.db
            .prepare(
              `UPDATE sync_meta
               SET cursor = ?, generation = ?, tip_block_height = ?, tip_block_hash = ?, updated_at_ms = ?
               WHERE id = 1`,
            )
            .run(newCursor, newGeneration, ancestorBlockHeight, ancestorBlockHash, updatedAt)

          const pendingCountRow = this.db
            .prepare("SELECT COUNT(*) as cnt FROM pending_intents WHERE status = 'pending'")
            .get() as { cnt: number }

          return {
            rolledBackCount,
            newGeneration,
            newCursor,
            tipBlockHeight: ancestorBlockHeight,
            tipBlockHash: ancestorBlockHash,
            preservedPendingIntentsCount: Number(pendingCountRow.cnt),
          }
        }),
      catch: (err) => {
        if (err instanceof SyncFencingError || err instanceof SqliteStorageError) {
          return err
        }
        return new SqliteStorageError({
          operation: "rollbackTo",
          reason: err instanceof Error ? err.message : String(err),
        })
      },
    })
  }

  /**
   * Verifies that the materialized SQLite `projection_rows` table is bit-for-bit identical
   * to a fresh pure fold from genesis over the persisted canonical `events` log.
   */
  verifyReplayEquivalence(): Effect.Effect<boolean, SqliteStorageError> {
    return Effect.try({
      try: () => {
        this.ensureOpen()
        const events = this.readAllEventsRaw()
        const folded = foldEventsFromGenesis(events)
        const stored = this.readProjectionRaw()
        return stableStringify(folded) === stableStringify(stored)
      },
      catch: (err) =>
        err instanceof SqliteStorageError
          ? err
          : new SqliteStorageError({
              operation: "verifyReplayEquivalence",
              reason: err instanceof Error ? err.message : String(err),
            }),
    })
  }

  getSnapshot(): Effect.Effect<SqliteSyncSnapshot, SqliteStorageError> {
    return Effect.try({
      try: () => {
        this.ensureOpen()
        return {
          meta: this.readMetaRaw(),
          projection: this.readProjectionRaw(),
          events: this.readAllEventsRaw(),
          pendingIntents: this.readIntentsRaw(),
        }
      },
      catch: (err) =>
        err instanceof SqliteStorageError
          ? err
          : new SqliteStorageError({
              operation: "getSnapshot",
              reason: err instanceof Error ? err.message : String(err),
            }),
    })
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }
}

export function openSqliteSyncStore(options: SqliteSyncStoreOptions): SqliteSyncStore {
  return new SqliteSyncStore(options)
}
