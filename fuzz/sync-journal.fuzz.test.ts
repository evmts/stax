// Seeded adversarial fuzzer for the Stax sync engine and the state-channel journal.
//
// Covers:
//   - packages/services/src/sync.ts: applyFencedEvent against an independent reference predicate
//     (hostile cursor and generation values, never throws, exact accept set, typed refusal, input
//     state never mutated, replay of an applied event is refused), makeInMemorySyncService (N
//     concurrent appends for the same next cursor yield exactly one success, advanceGeneration
//     fences out events stamped with the old generation, publish count equals applied count).
//   - packages/services/src/sqlite-sync.ts: a stateful campaign over openSqliteSyncStore(":memory:")
//     against a reference model. appendEvent (new, exact duplicate, conflicting duplicate, stale and
//     future generation, wrong parentHash, regressive height, conflicting tip hash, hostile numbers,
//     intent confirmation by right and wrong actor and hash, double confirmation), enqueueIntent
//     (new, exact replay, conflicting replay, invalid), recordBlockCheckpoint (exact replay,
//     conflicting replay, linked and unlinked above the latest checkpoint, unverifiable heights below
//     it), rollbackTo (valid ancestor, wrong hash, unverified sparse height, above tip, genesis with
//     right and wrong hash, hostile height and nowMs). After EVERY operation: the snapshot equals the
//     model, verifyReplayEquivalence() is true, generation changes only through a successful
//     rollbackTo and then by exactly +1, the cursor never decreases within a generation, a failed
//     operation leaves getSnapshot() unchanged, rollback never loses a pending intent and returns
//     intents confirmed by rolled-back events to pending.
//     stableStringify and appendEvent / enqueueIntent with hostile payloads (__proto__, constructor
//     and prototype keys at any depth, cycles, shared references, NaN, Infinity, functions,
//     symbols, bigint, undefined, sparse arrays, Date, Map, boxed primitives, class instances,
//     null-prototype objects): canonicalized identically to a reference and regardless of key
//     order, or refused with InvalidPayloadError, and Object.prototype is never polluted.
//     computeIntentActionHash and foldEventsFromGenesis are checked against references.
//   - packages/services/src/channel.ts: makeInMemoryJournalStore random append sequences with
//     valid and broken linkage, verifyChain after every step, and hashJournalEntry determinism,
//     sensitivity to every hashed field, and insensitivity to hex letter case.
//
// Reproduce a failure: STAX_FUZZ_SEED=<seed> bun test fuzz/sync-journal.fuzz.test.ts

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test"
import { createHash } from "node:crypto"
import { Cause, Effect, Exit } from "effect"
import {
  applyFencedEvent,
  hashJournalEntry,
  makeInMemoryJournalStore,
  makeInMemorySyncService,
  type JournalEntry,
  type SyncEvent,
  type SyncState,
  type SyncTransport,
} from "../packages/services/src/index.ts"
import {
  GENESIS_BLOCK_HASH,
  computeIntentActionHash,
  foldEventsFromGenesis,
  openSqliteSyncStore,
  stableStringify,
  type PendingIntentInput,
  type PersistedSyncEvent,
  type SqliteAppendEventInput,
  type SqliteSyncSnapshot,
  type SqliteSyncStore,
} from "../packages/services/src/sqlite-sync.ts"
import { FUZZ_SEED, HOSTILE_NUMBERS, Rng, VectorCounter, fuzzCase, iterations } from "./_harness.ts"

setDefaultTimeout(60_000)

const counter = new VectorCounter("sync-journal")
afterAll(() => counter.report())

type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly tag: string; readonly error: unknown }

function classify<A, E>(exit: Exit.Exit<A, E>): Outcome<A> {
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
  const error = Cause.squash(exit.cause)
  const tag =
    typeof error === "object" && error !== null && "_tag" in error
      ? String((error as { readonly _tag: unknown })._tag)
      : `untyped:${String(error)}`
  return { ok: false, tag, error }
}

async function settle<A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A>> {
  return classify(await Effect.runPromiseExit(effect))
}

function reasonOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "reason" in error) {
    return String((error as { readonly reason: unknown }).reason)
  }
  return String(error)
}

function assertNotPolluted(): void {
  const probe = {} as Record<string, unknown>
  if (probe.polluted !== undefined || Object.prototype.hasOwnProperty.call(Object.prototype, "polluted")) {
    throw new Error("Object.prototype was polluted")
  }
  if (Object.getPrototypeOf(probe) !== Object.prototype) throw new Error("Object prototype chain was replaced")
}

// ---------------------------------------------------------------------------------------------
// Reference canonical JSON (independent of stableStringify)
// ---------------------------------------------------------------------------------------------

class RefRefused extends Error {}

const REF_FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])

/** Reference for the stableStringify contract: JSON-only values, sorted keys, plain objects. */
function refCanon(value: unknown, onPath: Set<object> = new Set()): string {
  if (value === null) return "null"
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false"
    case "string":
      return JSON.stringify(value)
    case "number":
      if (!Number.isFinite(value)) throw new RefRefused("non-finite number")
      return String(value)
    case "object":
      break
    default:
      throw new RefRefused(`type ${typeof value}`)
  }
  const obj = value as object
  if (onPath.has(obj)) throw new RefRefused("cycle")
  onPath.add(obj)
  try {
    if (Array.isArray(obj)) {
      const parts: Array<string> = []
      for (let i = 0; i < obj.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) throw new RefRefused("hole")
        parts.push(refCanon(obj[i], onPath))
      }
      return `[${parts.join(",")}]`
    }
    const proto: unknown = Object.getPrototypeOf(obj)
    if (proto !== null && proto !== Object.prototype) throw new RefRefused("non-plain object")
    const keys = Object.getOwnPropertyNames(obj).sort()
    const parts: Array<string> = []
    for (const k of keys) {
      if (REF_FORBIDDEN.has(k)) throw new RefRefused(`forbidden key ${k}`)
      const v = (obj as Record<string, unknown>)[k]
      if (v === undefined) throw new RefRefused("undefined value")
      parts.push(`${JSON.stringify(k)}:${refCanon(v, onPath)}`)
    }
    return `{${parts.join(",")}}`
  } finally {
    onPath.delete(obj)
  }
}

function refTryCanon(value: unknown): string | undefined {
  try {
    return refCanon(value)
  } catch (err) {
    if (err instanceof RefRefused) return undefined
    throw err
  }
}

function refActionHash(actionType: string, payloadJson: string): string {
  const canonical = JSON.stringify(["stax:intent-action:v1", actionType, payloadJson])
  return `0x${createHash("sha256").update(canonical, "utf8").digest("hex")}`
}

function shuffled<T>(rng: Rng, items: ReadonlyArray<T>): Array<T> {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i)
    const tmp = out[i] as T
    out[i] = out[j] as T
    out[j] = tmp
  }
  return out
}

/** Deep clone of an acyclic accepted value with a shuffled key insertion order at every level. */
function reshuffle(rng: Rng, value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((item) => reshuffle(rng, item))
  const proto: unknown = Object.getPrototypeOf(value)
  const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>
  for (const k of shuffled(rng, Object.getOwnPropertyNames(value))) {
    Object.defineProperty(out, k, {
      value: reshuffle(rng, (value as Record<string, unknown>)[k]),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Part a: applyFencedEvent and makeInMemorySyncService
// ---------------------------------------------------------------------------------------------

function refAccept(stateGen: number, stateCursor: number, gen: number, cursor: number): boolean {
  if (!Number.isSafeInteger(gen) || !Number.isSafeInteger(cursor)) return false
  if (gen < stateGen) return false
  if (gen === stateGen) return cursor === stateCursor + 1
  return cursor > stateCursor
}

function fencingValue(rng: Rng, base: number): number {
  const r = rng.int(0, 99)
  if (r < 15) return rng.pick(HOSTILE_NUMBERS)
  if (r < 25) return rng.pick([0, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, -0])
  return base + rng.int(-2, 3)
}

describe("fuzz: applyFencedEvent fencing", () => {
  it("accepts exactly the reference set, never throws, never mutates its input", async () => {
    const rng = new Rng(FUZZ_SEED).fork(11)
    const n = iterations(3_000)
    let accepted = 0
    let refused = 0
    for (let i = 0; i < n; i++) {
      await fuzzCase("apply-fenced", i, () => {
        const sg = rng.bool(0.05) ? Number.MAX_SAFE_INTEGER : rng.int(0, 6)
        const sc = rng.bool(0.05) ? Number.MAX_SAFE_INTEGER : rng.int(0, 40)
        const prior: SyncEvent = { cursor: sc, generation: sg, actor: "0xprior", payload: { k: 1 }, timestampMs: 1 }
        const state: SyncState<Readonly<Record<string, unknown>>> = {
          generation: sg,
          cursor: sc,
          projection: { k: 1, nested: { list: [1, 2, 3] } },
          events: [prior],
        }
        const before = structuredClone(state)
        const event: SyncEvent<Readonly<Record<string, unknown>>> = {
          generation: rng.bool(0.5) ? sg + rng.int(0, 1) : fencingValue(rng, sg),
          cursor: rng.bool(0.5) ? sc + 1 : fencingValue(rng, sc),
          actor: "0xactor",
          payload: { v: i },
          timestampMs: 1_700_000_000_000 + i,
        }
        let projectorCalls = 0
        const projector = (acc: Readonly<Record<string, unknown>>, ev: SyncEvent<Readonly<Record<string, unknown>>>) => {
          projectorCalls += 1
          return { ...acc, ...ev.payload }
        }
        let exit: Exit.Exit<SyncState<Readonly<Record<string, unknown>>>, unknown>
        try {
          exit = Effect.runSyncExit(applyFencedEvent(state, event, projector))
        } catch (err) {
          throw new Error(`applyFencedEvent threw for gen=${String(event.generation)} cursor=${String(event.cursor)}: ${String(err)}`)
        }
        counter.tick()
        const res = classify(exit)
        const expected = refAccept(sg, sc, event.generation, event.cursor)
        const context = `state=(${sg},${sc}) event=(${String(event.generation)},${String(event.cursor)})`
        // The input state is never mutated, whatever the outcome.
        expect(state).toEqual(before)
        if (expected) {
          if (!res.ok) throw new Error(`${context}: reference accepts, got ${res.tag}`)
          accepted += 1
          expect(res.value.generation).toBe(event.generation)
          expect(res.value.cursor).toBe(event.cursor)
          expect(res.value.events.length).toBe(state.events.length + 1)
          expect(res.value.events[res.value.events.length - 1]).toBe(event as SyncEvent)
          expect(res.value.projection).toEqual({ ...state.projection, ...event.payload })
          expect(projectorCalls).toBe(1)
          // Replay of the same event against the new state is refused (idempotent fencing).
          const replay = classify(Effect.runSyncExit(applyFencedEvent(res.value, event, projector)))
          expect(replay.ok).toBe(false)
          if (!replay.ok) expect(replay.tag).toBe("SyncFencingError")
        } else {
          if (res.ok) throw new Error(`${context}: reference refuses, but the event was applied`)
          refused += 1
          expect(res.tag).toBe("SyncFencingError")
          expect(projectorCalls).toBe(0)
        }
      })
    }
    expect(accepted).toBeGreaterThan(n / 5)
    expect(refused).toBeGreaterThan(n / 5)
  })
})

describe("fuzz: makeInMemorySyncService", () => {
  it("N concurrent appends for the same next cursor produce exactly one success", async () => {
    const rng = new Rng(FUZZ_SEED).fork(12)
    const n = iterations(300)
    for (let t = 0; t < n; t++) {
      await fuzzCase("sync-concurrency", t, async () => {
        const published: Array<SyncEvent> = []
        const transport: SyncTransport = {
          publish: (event) => Effect.sync(() => void published.push(event)),
          pullSince: () => Effect.succeed([]),
        }
        const svc = makeInMemorySyncService(transport)
        const warm = rng.int(0, 5)
        for (let k = 0; k < warm; k++) {
          const s = await Effect.runPromise(svc.state())
          if (rng.bool(0.3)) await Effect.runPromise(svc.advanceGeneration())
          const s2 = await Effect.runPromise(svc.state())
          await Effect.runPromise(
            svc.append({ cursor: s.cursor + 1, generation: s2.generation, actor: "w", payload: { w: k }, timestampMs: k }),
          )
        }
        const base = await Effect.runPromise(svc.state())
        const publishedBefore = published.length
        const contenders = rng.int(2, 12)
        const events: Array<SyncEvent<Readonly<Record<string, unknown>>>> = []
        for (let k = 0; k < contenders; k++) {
          const gen = k === 0 ? base.generation : base.generation + rng.int(rng.bool(0.15) ? -1 : 0, 2)
          events.push({ cursor: base.cursor + 1, generation: gen, actor: `c${k}`, payload: { winner: k }, timestampMs: 1_000 + k })
        }
        const exits = await Promise.all(events.map((e) => Effect.runPromiseExit(svc.append(e))))
        counter.tick(contenders)
        const outcomes = exits.map((e) => classify(e))
        const wins = outcomes.filter((o) => o.ok).length
        expect(wins).toBe(1)
        for (const o of outcomes) if (!o.ok) expect(o.tag).toBe("SyncFencingError")
        const after = await Effect.runPromise(svc.state())
        expect(after.cursor).toBe(base.cursor + 1)
        expect(after.events.length).toBe(base.events.length + 1)
        expect(published.length - publishedBefore).toBe(1)
        const winner = outcomes.findIndex((o) => o.ok)
        expect(after.generation).toBe((events[winner] as SyncEvent).generation)
      })
    }
  })

  it("advanceGeneration fences out events stamped with the old generation", async () => {
    const root = new Rng(FUZZ_SEED).fork(13)
    const sessions = iterations(100)
    const steps = 20
    let fencedOut = 0
    let applied = 0
    for (let s = 0; s < sessions; s++) {
      const rng = root.fork(s)
      const published: Array<SyncEvent> = []
      const svc = makeInMemorySyncService({
        publish: (event) => Effect.sync(() => void published.push(event)),
        pullSince: () => Effect.succeed([]),
      })
      let g = 1
      let c = 0
      let events = 0
      let oldGenerations: Array<number> = []
      for (let i = 0; i < steps; i++) {
        await fuzzCase("sync-advance", s * steps + i, async () => {
          counter.tick()
          if (rng.bool(0.25)) {
            const next = await Effect.runPromise(svc.advanceGeneration())
            oldGenerations = [...oldGenerations, g]
            g += 1
            expect(next).toBe(g)
            return
          }
          const useOld = oldGenerations.length > 0 && rng.bool(0.3)
          const gen = useOld ? rng.pick(oldGenerations) : rng.bool(0.85) ? g + rng.int(0, 1) : fencingValue(rng, g)
          const cursor = rng.bool(0.7) ? c + rng.int(1, 2) : fencingValue(rng, c)
          const expected = refAccept(g, c, gen, cursor)
          const res = await settle(svc.append({ cursor, generation: gen, actor: "a", payload: { i }, timestampMs: i }))
          if (useOld) {
            expect(res.ok).toBe(false)
            fencedOut += 1
          }
          expect(res.ok).toBe(expected)
          if (res.ok) {
            g = gen
            c = cursor
            events += 1
            applied += 1
          } else {
            expect(res.tag).toBe("SyncFencingError")
          }
          const st = await Effect.runPromise(svc.state())
          expect(st.generation).toBe(g)
          expect(st.cursor).toBe(c)
          expect(st.events.length).toBe(events)
          expect(published.length).toBe(events)
        })
      }
    }
    expect(fencedOut).toBeGreaterThan(0)
    expect(applied).toBeGreaterThan(sessions)
  })
})

// ---------------------------------------------------------------------------------------------
// Part b: SqliteSyncStore against a reference model
// ---------------------------------------------------------------------------------------------

const ACTORS: ReadonlyArray<string> = [
  "0x1111111111111111111111111111111111111111",
  "0x2222222222222222222222222222222222222222",
  "0x3333333333333333333333333333333333333333",
]
const ACTION_TYPES: ReadonlyArray<string> = ["swap", "transfer", "approve"]
const PAYLOAD_KEYS: ReadonlyArray<string> = ["a", "b", "c", "d", "e", "10", "2", "Z", ""]

function blockHash(height: number, fork: number): string {
  const h = height.toString(16).padStart(8, "0")
  const f = fork.toString(16).padStart(8, "0")
  return `0x${h}${f}`.padEnd(66, "b")
}

function randomJsonValue(rng: Rng, depth: number): unknown {
  const r = rng.int(0, 9)
  if (r < 3) return rng.int(-1_000, 1_000)
  if (r < 5) return rng.pick(["x", "y", "", "é", "quote\"", "nl\n"])
  if (r < 6) return rng.bool()
  if (r < 7) return rng.pick([0.5, -2.25, 1e21, -0])
  if (depth > 1) return rng.int(0, 9)
  if (r < 8) return [randomJsonValue(rng, depth + 1), randomJsonValue(rng, depth + 1)]
  return { x: randomJsonValue(rng, depth + 1), w: randomJsonValue(rng, depth + 1) }
}

function randomPayload(rng: Rng): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const n = rng.int(0, 4)
  for (let i = 0; i < n; i++) {
    const k = rng.pick(PAYLOAD_KEYS)
    // null is a tombstone that deletes the projection row.
    out[k] = rng.bool(0.15) ? null : randomJsonValue(rng, 0)
  }
  return out
}

interface MEvent {
  readonly cursor: number
  readonly operationId: string
  readonly generation: number
  readonly blockHeight: number
  readonly blockHash: string
  readonly actor: string
  readonly payloadJson: string
  readonly timestampMs: number
}

interface MIntent {
  readonly intentId: string
  readonly actor: string
  readonly actionType: string
  readonly actionHash: string
  readonly payloadJson: string
  readonly createdAtMs: number
  status: "pending" | "confirmed"
  confirmedOperationId: string | undefined
}

interface MCheckpoint {
  readonly hash: string
  readonly parent: string
}

type Prediction =
  | { readonly kind: "fail"; readonly tag: string; readonly why: string }
  | { readonly kind: "ok"; readonly commit: () => void; readonly check: (value: unknown) => void }

function isSafeNonNeg(x: number): boolean {
  return Number.isSafeInteger(x) && x >= 0
}

class SqlModel {
  cursor = 0
  generation = 1
  tipHeight = 0
  tipHash = GENESIS_BLOCK_HASH
  readonly genesis = GENESIS_BLOCK_HASH
  updatedAtMs = 0
  events: Array<MEvent> = []
  readonly checkpoints = new Map<number, MCheckpoint>([[0, { hash: GENESIS_BLOCK_HASH, parent: GENESIS_BLOCK_HASH }]])
  readonly intents = new Map<string, MIntent>()

  latestCheckpointHeight(): number {
    return Math.max(...this.checkpoints.keys())
  }

  fold(): Record<string, unknown> {
    const acc = Object.create(null) as Record<string, unknown>
    for (const e of this.events) {
      const payload = JSON.parse(e.payloadJson) as Record<string, unknown>
      for (const k of Object.keys(payload)) {
        if (payload[k] === null) delete acc[k]
        else acc[k] = payload[k]
      }
    }
    return acc
  }

  view(): string {
    const intents = [...this.intents.values()]
      .sort((x, y) => (x.intentId < y.intentId ? -1 : x.intentId > y.intentId ? 1 : 0))
      .map((it) => ({
        intentId: it.intentId,
        actor: it.actor,
        actionType: it.actionType,
        actionHash: it.actionHash,
        payload: JSON.parse(it.payloadJson) as unknown,
        createdAtMs: it.createdAtMs,
        status: it.status,
        confirmedOperationId: it.confirmedOperationId ?? null,
      }))
    return refCanon({
      meta: {
        cursor: this.cursor,
        generation: this.generation,
        tipBlockHeight: this.tipHeight,
        tipBlockHash: this.tipHash,
        genesisHash: this.genesis,
        updatedAtMs: this.updatedAtMs,
      },
      events: this.events.map((e) => ({
        cursor: e.cursor,
        operationId: e.operationId,
        generation: e.generation,
        blockHeight: e.blockHeight,
        blockHash: e.blockHash,
        actor: e.actor,
        payload: JSON.parse(e.payloadJson) as unknown,
        timestampMs: e.timestampMs,
      })),
      projection: this.fold(),
      intents,
    })
  }

  predictAppend(input: SqliteAppendEventInput): Prediction {
    const fail = (tag: string, why: string): Prediction => ({ kind: "fail", tag, why })
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) return fail("InvalidPayloadError", "generation")
    if (!Number.isSafeInteger(input.blockHeight) || input.blockHeight < 1) return fail("InvalidPayloadError", "blockHeight")
    if (!isSafeNonNeg(input.timestampMs)) return fail("InvalidPayloadError", "timestampMs")
    if (input.operationId.length === 0) return fail("InvalidPayloadError", "operationId")
    if (input.blockHash.length === 0) return fail("InvalidPayloadError", "blockHash")
    if (input.actor.length === 0) return fail("InvalidPayloadError", "actor")
    const p = input.payload as unknown
    if (p === null || typeof p !== "object" || Array.isArray(p)) return fail("InvalidPayloadError", "payload shape")
    const payloadJson = refTryCanon(p)
    if (payloadJson === undefined) return fail("InvalidPayloadError", "payload content")
    if (input.generation !== this.generation) return fail("SyncFencingError", "generation fence")
    const existing = this.events.find((e) => e.operationId === input.operationId)
    if (existing !== undefined) {
      if (existing.payloadJson !== payloadJson || existing.blockHeight !== input.blockHeight || existing.blockHash !== input.blockHash) {
        return fail("PayloadConflictError", "duplicate operationId conflict")
      }
      return {
        kind: "ok",
        commit: () => {},
        check: (value) => {
          const v = value as { applied: boolean; duplicate: boolean; event: PersistedSyncEvent }
          expect(v.applied).toBe(false)
          expect(v.duplicate).toBe(true)
          expect(v.event.cursor).toBe(existing.cursor)
          expect(v.event.actor).toBe(existing.actor)
        },
      }
    }
    if (input.blockHeight < this.tipHeight) return fail("SyncFencingError", "regressive height")
    if (input.blockHeight === this.tipHeight && this.tipHeight > 0 && input.blockHash !== this.tipHash) {
      return fail("SyncFencingError", "conflicting tip hash")
    }
    const cp = this.checkpoints.get(input.blockHeight)
    let insertCheckpoint: MCheckpoint | undefined
    if (input.blockHeight > this.tipHeight) {
      // The checkpoints form one linear chain. A new block links to its newest entry (the head),
      // and a height between the event tip and the head must BE a recorded checkpoint.
      const headHeight = this.latestCheckpointHeight()
      const head = this.checkpoints.get(headHeight) as MCheckpoint
      if (input.blockHeight > headHeight) {
        if (input.parentHash !== undefined && input.parentHash !== head.hash) return fail("SyncFencingError", "parent link to head")
        insertCheckpoint = { hash: input.blockHash, parent: head.hash }
      } else {
        if (cp === undefined) return fail("SyncFencingError", "unverifiable height at or below head")
        if (cp.hash !== input.blockHash || (input.parentHash !== undefined && cp.parent !== input.parentHash)) {
          return fail("SyncFencingError", "checkpoint conflict")
        }
      }
    } else if (cp !== undefined) {
      if (cp.hash !== input.blockHash) return fail("SyncFencingError", "checkpoint hash")
      if (input.parentHash !== undefined && cp.parent !== input.parentHash) return fail("SyncFencingError", "checkpoint parent")
    }
    let confirmIntent: MIntent | undefined
    if (input.confirmsIntentId !== undefined) {
      const ah = input.confirmsActionHash ?? ""
      if (ah.length === 0) return fail("IntentConfirmationMismatchError", "empty action hash")
      const intent = this.intents.get(input.confirmsIntentId)
      if (intent === undefined || intent.status !== "pending" || intent.actor !== input.actor || intent.actionHash !== ah) {
        return fail("IntentConfirmationMismatchError", "intent binding")
      }
      confirmIntent = intent
    }
    const nextCursor = this.cursor + 1
    return {
      kind: "ok",
      commit: () => {
        this.events.push({
          cursor: nextCursor,
          operationId: input.operationId,
          generation: this.generation,
          blockHeight: input.blockHeight,
          blockHash: input.blockHash,
          actor: input.actor,
          payloadJson,
          timestampMs: input.timestampMs,
        })
        if (insertCheckpoint !== undefined) this.checkpoints.set(input.blockHeight, insertCheckpoint)
        if (confirmIntent !== undefined) {
          confirmIntent.status = "confirmed"
          confirmIntent.confirmedOperationId = input.operationId
        }
        this.cursor = nextCursor
        this.tipHeight = input.blockHeight
        this.tipHash = input.blockHash
        this.updatedAtMs = input.timestampMs
      },
      check: (value) => {
        const v = value as { applied: boolean; duplicate: boolean; event: PersistedSyncEvent }
        expect(v.applied).toBe(true)
        expect(v.duplicate).toBe(false)
        expect(v.event.cursor).toBe(nextCursor)
      },
    }
  }

  predictEnqueue(input: PendingIntentInput): Prediction {
    const fail = (tag: string, why: string): Prediction => ({ kind: "fail", tag, why })
    if (!isSafeNonNeg(input.createdAtMs)) return fail("InvalidPayloadError", "createdAtMs")
    if (input.intentId.length === 0) return fail("InvalidPayloadError", "intentId")
    if (input.actor.length === 0) return fail("InvalidPayloadError", "actor")
    if (input.actionType.length === 0) return fail("InvalidPayloadError", "actionType")
    const p = input.payload as unknown
    if (p === null || typeof p !== "object" || Array.isArray(p)) return fail("InvalidPayloadError", "payload shape")
    const payloadJson = refTryCanon(p)
    if (payloadJson === undefined) return fail("InvalidPayloadError", "payload content")
    const actionHash =
      input.actionHash !== undefined && input.actionHash.length > 0 ? input.actionHash : refActionHash(input.actionType, payloadJson)
    const existing = this.intents.get(input.intentId)
    if (existing !== undefined) {
      if (existing.payloadJson !== payloadJson || existing.actor !== input.actor || existing.actionType !== input.actionType || existing.actionHash !== actionHash) {
        return fail("PayloadConflictError", "intent conflict")
      }
      return {
        kind: "ok",
        commit: () => {},
        check: (value) => {
          const v = value as { status: string; actionHash: string }
          expect(v.status).toBe(existing.status)
          expect(v.actionHash).toBe(existing.actionHash)
        },
      }
    }
    return {
      kind: "ok",
      commit: () => {
        this.intents.set(input.intentId, {
          intentId: input.intentId,
          actor: input.actor,
          actionType: input.actionType,
          actionHash,
          payloadJson,
          createdAtMs: input.createdAtMs,
          status: "pending",
          confirmedOperationId: undefined,
        })
      },
      check: (value) => {
        const v = value as { status: string; actionHash: string }
        expect(v.status).toBe("pending")
        expect(v.actionHash).toBe(actionHash)
      },
    }
  }

  predictCheckpoint(height: number, hash: string, parent: string): Prediction {
    const fail = (tag: string, why: string): Prediction => ({ kind: "fail", tag, why })
    if (!Number.isSafeInteger(height) || height < 1) return fail("InvalidPayloadError", "height")
    if (!hash || !parent) return fail("InvalidPayloadError", "empty hash")
    const existing = this.checkpoints.get(height)
    const noop = () => {}
    const check = () => {}
    if (existing !== undefined) {
      if (existing.hash !== hash || existing.parent !== parent) return fail("SyncFencingError", "conflicting replay")
      return { kind: "ok", commit: noop, check }
    }
    const latestHeight = this.latestCheckpointHeight()
    const latest = this.checkpoints.get(latestHeight) as MCheckpoint
    if (height < latestHeight) return fail("SyncFencingError", "below latest")
    if (height > latestHeight && parent !== latest.hash) return fail("SyncFencingError", "unlinked")
    return { kind: "ok", commit: () => void this.checkpoints.set(height, { hash, parent }), check }
  }

  predictRollback(height: number, hash: string, nowMs: number): Prediction & { readonly orphanOps?: ReadonlyArray<string> } {
    const fail = (tag: string, why: string): Prediction => ({ kind: "fail", tag, why })
    if (!Number.isSafeInteger(height) || height < 0 || height > this.tipHeight) return fail("SyncFencingError", "height range")
    if (height === 0) {
      if (hash !== this.genesis) return fail("SyncFencingError", "genesis hash")
    } else {
      const cp = this.checkpoints.get(height)
      const atHeight = this.events.filter((e) => e.blockHeight === height)
      // Model invariant: every retained event at one height carries one hash.
      if (new Set(atHeight.map((e) => e.blockHash)).size > 1) throw new Error(`model invariant: two hashes at height ${height}`)
      if (cp === undefined && atHeight.length === 0) return fail("SyncFencingError", "unverified sparse height")
      if (cp !== undefined && cp.hash !== hash) return fail("SyncFencingError", "checkpoint hash")
      const ev = atHeight[0]
      if (ev !== undefined && ev.blockHash !== hash) return fail("SyncFencingError", "event hash")
    }
    if (!isSafeNonNeg(nowMs)) return fail("SyncFencingError", "nowMs")
    const orphans = this.events.filter((e) => e.blockHeight > height)
    const orphanOps = orphans.map((e) => e.operationId)
    const remaining = this.events.filter((e) => e.blockHeight <= height)
    const newCursor = remaining.length > 0 ? (remaining[remaining.length - 1] as MEvent).cursor : 0
    const newGeneration = this.generation + 1
    return {
      kind: "ok",
      orphanOps,
      commit: () => {
        const orphanSet = new Set(orphanOps)
        for (const it of this.intents.values()) {
          if (it.confirmedOperationId !== undefined && orphanSet.has(it.confirmedOperationId)) {
            it.status = "pending"
            it.confirmedOperationId = undefined
          }
        }
        this.events = remaining
        for (const h of [...this.checkpoints.keys()]) if (h > height) this.checkpoints.delete(h)
        this.cursor = newCursor
        this.generation = newGeneration
        this.tipHeight = height
        this.tipHash = hash
        this.updatedAtMs = nowMs
      },
      check: (value) => {
        const v = value as {
          rolledBackCount: number
          newGeneration: number
          newCursor: number
          tipBlockHeight: number
          tipBlockHash: string
          preservedPendingIntentsCount: number
        }
        expect(v.rolledBackCount).toBe(orphanOps.length)
        expect(v.newGeneration).toBe(newGeneration)
        expect(v.newCursor).toBe(newCursor)
        expect(v.tipBlockHeight).toBe(height)
        expect(v.tipBlockHash).toBe(hash)
        // Counted after commit, see the caller.
      },
    }
  }
}

function snapshotView(snap: SqliteSyncSnapshot): string {
  const intents = [...snap.pendingIntents]
    .sort((x, y) => (x.intentId < y.intentId ? -1 : x.intentId > y.intentId ? 1 : 0))
    .map((it) => ({
      intentId: it.intentId,
      actor: it.actor,
      actionType: it.actionType,
      actionHash: it.actionHash,
      payload: it.payload,
      createdAtMs: it.createdAtMs,
      status: it.status,
      confirmedOperationId: it.confirmedOperationId ?? null,
    }))
  return refCanon({
    meta: { ...snap.meta },
    events: snap.events.map((e) => ({ ...e })),
    projection: snap.projection,
    intents,
  })
}

interface CheckpointQuery {
  readonly db: { readonly prepare: (sql: string) => { readonly all: () => ReadonlyArray<unknown> } }
}

/** Reads block_checkpoints directly. getSnapshot() does not expose them. */
function readCheckpoints(store: SqliteSyncStore): Map<number, MCheckpoint> {
  const rows = (store as unknown as CheckpointQuery).db
    .prepare("SELECT block_height, block_hash, parent_hash FROM block_checkpoints ORDER BY block_height ASC")
    .all() as ReadonlyArray<{ readonly block_height: number; readonly block_hash: string; readonly parent_hash: string }>
  return new Map(rows.map((r) => [Number(r.block_height), { hash: String(r.block_hash), parent: String(r.parent_hash) }] as const))
}

function assertLinearChain(cps: ReadonlyMap<number, MCheckpoint>, tipHeight: number, tipHash: string, genesis: string): void {
  const heights = [...cps.keys()].sort((a, b) => a - b)
  if (heights[0] !== 0) throw new Error("checkpoint chain does not start at genesis")
  const g = cps.get(0) as MCheckpoint
  if (g.hash !== genesis || g.parent !== genesis) throw new Error("genesis checkpoint was altered")
  for (let i = 1; i < heights.length; i++) {
    const cur = cps.get(heights[i] as number) as MCheckpoint
    const prev = cps.get(heights[i - 1] as number) as MCheckpoint
    if (cur.parent !== prev.hash) {
      throw new Error(`checkpoint chain broken at height ${String(heights[i])}: parent ${cur.parent} != ${prev.hash}`)
    }
  }
  const tipCp = cps.get(tipHeight)
  if (tipCp === undefined || tipCp.hash !== tipHash) throw new Error(`event tip (${tipHeight}, ${tipHash}) is not a checkpoint`)
}

async function snapshotOf(store: SqliteSyncStore): Promise<SqliteSyncSnapshot> {
  return Effect.runPromise(store.getSnapshot())
}

type StepKind =
  | "append-new"
  | "append-dup"
  | "append-conflict"
  | "append-gen"
  | "append-parent"
  | "append-low"
  | "append-confirm"
  | "append-invalid"
  | "enqueue"
  | "checkpoint"
  | "rollback"

const STEP_WEIGHTS: ReadonlyArray<readonly [StepKind, number]> = [
  ["append-new", 24],
  ["append-dup", 6],
  ["append-conflict", 5],
  ["append-gen", 5],
  ["append-parent", 4],
  ["append-low", 5],
  ["append-confirm", 10],
  ["append-invalid", 3],
  ["enqueue", 12],
  ["checkpoint", 12],
  ["rollback", 14],
]

function pickStep(rng: Rng): StepKind {
  const total = STEP_WEIGHTS.reduce((acc, [, w]) => acc + w, 0)
  let r = rng.int(0, total - 1)
  for (const [kind, w] of STEP_WEIGHTS) {
    if (r < w) return kind
    r -= w
  }
  return "append-new"
}

describe("fuzz: SqliteSyncStore against a reference model", () => {
  it("every operation matches the model and keeps replay, fencing, atomicity and intent invariants", async () => {
    const root = new Rng(FUZZ_SEED).fork(21)
    const stores = iterations(30)
    const steps = 100
    const outcomes = new Map<string, number>()
    let rollbacksOk = 0
    let restoredIntents = 0

    for (let s = 0; s < stores; s++) {
      const rng = root.fork(s)
      const store = openSqliteSyncStore({ path: ":memory:" })
      const model = new SqlModel()
      let opSeq = 0
      let intentSeq = 0
      let clock = 1_700_000_000_000
      const enqueued: Array<PendingIntentInput> = []
      try {
        for (let i = 0; i < steps; i++) {
          await fuzzCase("sqlite-model", s * steps + i, async () => {
            clock += rng.int(1, 5_000)
            const kind = pickStep(rng)
            const before = await snapshotOf(store)
            const beforeView = snapshotView(before)
            const checkpointsBefore = readCheckpoints(store)
            expect(beforeView).toBe(model.view())

            const freshAppend = (): SqliteAppendEventInput => {
              const tip = model.tipHeight
              const headHeight = model.latestCheckpointHeight()
              const headHash = (model.checkpoints.get(headHeight) as MCheckpoint).hash
              const between = [...model.checkpoints.keys()].filter((h) => h > tip)
              const height =
                tip === 0 && between.length === 0
                  ? rng.int(1, 3)
                  : between.length > 0 && rng.bool(0.3)
                    ? rng.pick(between)
                    : rng.bool(0.3) && tip > 0
                      ? tip
                      : tip + rng.int(1, 3)
              const cp = model.checkpoints.get(height)
              const hash = height === tip ? model.tipHash : cp !== undefined && rng.bool(0.8) ? cp.hash : blockHash(height, rng.int(0, 2))
              const pr = rng.int(0, 99)
              const parentHash =
                pr < 45
                  ? undefined
                  : pr < 92
                    ? cp !== undefined
                      ? cp.parent
                      : height > headHeight
                        ? headHash
                        : model.tipHash
                    : blockHash(Math.max(0, height - 1), 7)
              return {
                operationId: `op-${s}-${opSeq++}`,
                generation: model.generation,
                blockHeight: height,
                blockHash: hash,
                ...(parentHash !== undefined ? { parentHash } : {}),
                actor: rng.pick(ACTORS),
                payload: randomPayload(rng),
                timestampMs: clock,
              }
            }

            let label: string = kind
            let run: () => Promise<Outcome<unknown>>
            let prediction: Prediction & { readonly orphanOps?: ReadonlyArray<string> }

            switch (kind) {
              case "append-new":
              case "append-parent":
              case "append-gen":
              case "append-invalid":
              case "append-confirm":
              case "append-dup":
              case "append-conflict":
              case "append-low": {
                let input: SqliteAppendEventInput = freshAppend()
                if (kind === "append-parent") {
                  input = { ...input, blockHeight: model.tipHeight + 1, blockHash: blockHash(model.tipHeight + 1, 5), parentHash: blockHash(model.tipHeight, 6) }
                } else if (kind === "append-gen") {
                  input = { ...input, generation: rng.pick([model.generation - 1, model.generation + 1, model.generation + 7, 0, ...HOSTILE_NUMBERS]) }
                } else if (kind === "append-invalid") {
                  const which = rng.int(0, 5)
                  if (which === 0) input = { ...input, blockHeight: rng.pick([0, ...HOSTILE_NUMBERS]) }
                  else if (which === 1) input = { ...input, timestampMs: rng.pick(HOSTILE_NUMBERS.filter((x) => !isSafeNonNeg(x))) }
                  else if (which === 2) input = { ...input, operationId: "" }
                  else if (which === 3) input = { ...input, blockHash: "" }
                  else if (which === 4) input = { ...input, actor: "" }
                  else input = { ...input, payload: rng.pick([[1, 2], null, "str"]) as unknown as Record<string, unknown> }
                } else if (kind === "append-confirm") {
                  const ids = [...model.intents.keys()]
                  const intent = ids.length > 0 && rng.bool(0.9) ? model.intents.get(rng.pick(ids)) : undefined
                  const intentId = intent?.intentId ?? `intent-missing-${i}`
                  const actor = intent !== undefined && rng.bool(0.75) ? intent.actor : rng.pick(ACTORS)
                  const hr = rng.int(0, 99)
                  const confirmsActionHash =
                    hr < 70 && intent !== undefined ? intent.actionHash : hr < 80 ? `0x${"ab".repeat(32)}` : hr < 90 ? "" : undefined
                  input = { ...input, actor, confirmsIntentId: intentId, ...(confirmsActionHash !== undefined ? { confirmsActionHash } : {}) }
                  label = `append-confirm:${intent?.status ?? "missing"}`
                } else if (kind === "append-dup" || kind === "append-conflict") {
                  const e = model.events.length > 0 ? rng.pick(model.events) : undefined
                  if (e !== undefined) {
                    const payload = reshuffle(rng, JSON.parse(e.payloadJson)) as Record<string, unknown>
                    input = {
                      operationId: e.operationId,
                      generation: model.generation,
                      blockHeight: e.blockHeight,
                      blockHash: e.blockHash,
                      actor: rng.pick(ACTORS),
                      payload,
                      timestampMs: clock,
                    }
                    if (kind === "append-dup" && rng.bool(0.3) && model.intents.size > 0) {
                      // A duplicate never confirms anything, even when it names a pending intent.
                      const it = model.intents.get(rng.pick([...model.intents.keys()])) as MIntent
                      input = { ...input, confirmsIntentId: it.intentId, confirmsActionHash: it.actionHash, actor: it.actor }
                    }
                    if (kind === "append-conflict") {
                      const which = rng.int(0, 2)
                      if (which === 0) input = { ...input, payload: { ...payload, conflict: i } }
                      else if (which === 1) input = { ...input, blockHeight: e.blockHeight + 1 }
                      else input = { ...input, blockHash: blockHash(e.blockHeight, 9) }
                    }
                  }
                } else if (kind === "append-low") {
                  if (model.tipHeight >= 2 && rng.bool(0.6)) {
                    input = { ...input, blockHeight: rng.int(1, model.tipHeight - 1), blockHash: blockHash(1, 3) }
                  } else if (model.tipHeight >= 1) {
                    input = { ...input, blockHeight: model.tipHeight, blockHash: blockHash(model.tipHeight, 8) }
                  }
                }
                const finalInput = input
                prediction = model.predictAppend(finalInput)
                run = () => settle(store.appendEvent(finalInput))
                break
              }
              case "enqueue": {
                const r = rng.int(0, 99)
                let input: PendingIntentInput
                if (r < 25 && enqueued.length > 0) {
                  const prev = rng.pick(enqueued)
                  input = { ...prev, payload: reshuffle(rng, prev.payload) as Record<string, unknown>, createdAtMs: clock }
                  label = "enqueue-replay"
                } else if (r < 38 && enqueued.length > 0) {
                  const prev = rng.pick(enqueued)
                  const which = rng.int(0, 2)
                  input =
                    which === 0
                      ? { ...prev, payload: { ...prev.payload, changed: true } }
                      : which === 1
                        ? { ...prev, actor: rng.pick(ACTORS.filter((a) => a !== prev.actor)) }
                        : { ...prev, actionType: `${prev.actionType}-x` }
                  label = "enqueue-conflict"
                } else if (r < 45) {
                  const which = rng.int(0, 4)
                  const base: PendingIntentInput = { intentId: `intent-bad-${i}`, actor: rng.pick(ACTORS), actionType: "swap", payload: {}, createdAtMs: clock }
                  input =
                    which === 0
                      ? { ...base, createdAtMs: rng.pick(HOSTILE_NUMBERS.filter((x) => !isSafeNonNeg(x))) }
                      : which === 1
                        ? { ...base, intentId: "" }
                        : which === 2
                          ? { ...base, actor: "" }
                          : which === 3
                            ? { ...base, actionType: "" }
                            : { ...base, payload: { nan: Number.NaN } }
                  label = "enqueue-invalid"
                } else {
                  const ar = rng.int(0, 9)
                  input = {
                    intentId: `intent-${s}-${intentSeq++}`,
                    actor: rng.pick(ACTORS),
                    actionType: rng.pick(ACTION_TYPES),
                    payload: randomPayload(rng),
                    createdAtMs: clock,
                    ...(ar < 4 ? { actionHash: rng.hex(32) } : ar < 5 ? { actionHash: "" } : {}),
                  }
                  label = "enqueue-new"
                }
                const finalInput = input
                prediction = model.predictEnqueue(finalInput)
                if (prediction.kind === "ok" && label === "enqueue-new") enqueued.push(finalInput)
                run = () => settle(store.enqueueIntent(finalInput))
                break
              }
              case "checkpoint": {
                const heights = [...model.checkpoints.keys()].filter((h) => h >= 1)
                const latestHeight = model.latestCheckpointHeight()
                const latest = model.checkpoints.get(latestHeight) as MCheckpoint
                const r = rng.int(0, 99)
                let height: number
                let hash: string
                let parent: string
                if (r < 15 && heights.length > 0) {
                  height = rng.pick(heights)
                  const cp = model.checkpoints.get(height) as MCheckpoint
                  hash = cp.hash
                  parent = cp.parent
                  label = "checkpoint-replay"
                } else if (r < 25 && heights.length > 0) {
                  height = rng.pick(heights)
                  const cp = model.checkpoints.get(height) as MCheckpoint
                  hash = rng.bool() ? blockHash(height, 9) : cp.hash
                  parent = hash === cp.hash ? blockHash(height - 1, 9) : cp.parent
                  label = "checkpoint-conflict"
                } else if (r < 60) {
                  height = latestHeight + rng.int(1, 3)
                  hash = blockHash(height, rng.int(0, 2))
                  parent = latest.hash
                  label = "checkpoint-linked"
                } else if (r < 75) {
                  height = latestHeight + rng.int(1, 3)
                  hash = blockHash(height, rng.int(0, 2))
                  parent = blockHash(height - 1, 9)
                  label = "checkpoint-unlinked"
                } else if (r < 92) {
                  const gaps: Array<number> = []
                  for (let h = 1; h < latestHeight; h++) if (!model.checkpoints.has(h)) gaps.push(h)
                  height = gaps.length > 0 ? rng.pick(gaps) : Math.max(1, latestHeight - 1)
                  const below = [...model.checkpoints.keys()].filter((h) => h < height)
                  const prevHash = (model.checkpoints.get(Math.max(...below)) as MCheckpoint).hash
                  hash = blockHash(height, 4)
                  parent = rng.bool() ? prevHash : blockHash(height - 1, 4)
                  label = "checkpoint-below-latest"
                } else {
                  const which = rng.int(0, 2)
                  height = which === 0 ? rng.pick([0, ...HOSTILE_NUMBERS]) : latestHeight + 1
                  hash = which === 1 ? "" : blockHash(latestHeight + 1, 0)
                  parent = which === 2 ? "" : latest.hash
                  label = "checkpoint-invalid"
                }
                const [h, bh, ph] = [height, hash, parent]
                prediction = model.predictCheckpoint(h, bh, ph)
                if (label === "checkpoint-below-latest" && !model.checkpoints.has(h) && h < latestHeight) {
                  // The documented contract: any height below the latest that is not an exact replay is refused.
                  expect(prediction.kind).toBe("fail")
                }
                run = async () => {
                  const res = await settle(store.recordBlockCheckpoint({ blockHeight: h, blockHash: bh, parentHash: ph }))
                  if (res.ok) {
                    const v = res.value as { blockHeight: number; blockHash: string; parentHash: string }
                    expect(v.blockHeight).toBe(h)
                    expect(v.blockHash).toBe(bh)
                  }
                  return res
                }
                break
              }
              case "rollback": {
                const candidates = new Set<number>([0])
                for (const h of model.checkpoints.keys()) if (h <= model.tipHeight) candidates.add(h)
                for (const e of model.events) candidates.add(e.blockHeight)
                const hashAt = (h: number): string =>
                  h === 0
                    ? model.genesis
                    : (model.checkpoints.get(h)?.hash ?? (model.events.find((e) => e.blockHeight === h) as MEvent).blockHash)
                const r = rng.int(0, 99)
                let height: number
                let hash: string
                let nowMs = clock
                if (r < 45) {
                  height = rng.pick([...candidates])
                  hash = hashAt(height)
                  label = height === 0 ? "rollback-genesis" : "rollback-valid"
                } else if (r < 58) {
                  height = rng.pick([...candidates])
                  hash = blockHash(height, 9)
                  label = height === 0 ? "rollback-genesis-wrong" : "rollback-wrong-hash"
                } else if (r < 70) {
                  const sparse: Array<number> = []
                  for (let h = 1; h <= model.tipHeight; h++) if (!candidates.has(h)) sparse.push(h)
                  height = sparse.length > 0 ? rng.pick(sparse) : model.tipHeight + 1
                  hash = blockHash(height, 0)
                  label = "rollback-sparse"
                } else if (r < 80) {
                  height = model.tipHeight + rng.int(1, 4)
                  hash = blockHash(height, 0)
                  label = "rollback-above-tip"
                } else if (r < 90) {
                  height = rng.pick([-1, ...HOSTILE_NUMBERS])
                  hash = model.genesis
                  label = "rollback-hostile-height"
                } else {
                  height = rng.pick([...candidates])
                  hash = hashAt(height)
                  nowMs = rng.pick(HOSTILE_NUMBERS.filter((x) => !isSafeNonNeg(x)))
                  label = "rollback-hostile-now"
                }
                const [h, bh, now] = [height, hash, nowMs]
                prediction = model.predictRollback(h, bh, now)
                run = () => settle(store.rollbackTo(h, bh, now))
                break
              }
              default:
                throw new Error(`unreachable step kind ${String(kind)}`)
            }

            const res = await run()
            counter.tick()
            const outcomeKey = `${label}:${res.ok ? "ok" : res.tag}`
            outcomes.set(outcomeKey, (outcomes.get(outcomeKey) ?? 0) + 1)
            const context = `step=${kind} label=${label}`

            if (prediction.kind === "fail") {
              if (res.ok) throw new Error(`${context}: model refuses (${prediction.why}) but the store accepted`)
              if (res.tag !== prediction.tag) {
                throw new Error(`${context}: expected ${prediction.tag} (${prediction.why}), got ${res.tag}: ${reasonOf(res.error)}`)
              }
            } else {
              if (!res.ok) throw new Error(`${context}: model accepts but the store refused with ${res.tag}: ${reasonOf(res.error)}`)
              prediction.check(res.value)
              prediction.commit()
            }

            const after = await snapshotOf(store)
            const afterView = snapshotView(after)
            // Differential: the store equals the reference model after every step.
            if (afterView !== model.view()) {
              throw new Error(`${context}: store diverged from model\nstore=${afterView}\nmodel=${model.view()}`)
            }
            // The stored checkpoints equal the model and form one linear chain containing the tip.
            const checkpointsAfter = readCheckpoints(store)
            expect(refCanon(Object.fromEntries(checkpointsAfter))).toBe(refCanon(Object.fromEntries(model.checkpoints)))
            assertLinearChain(checkpointsAfter, after.meta.tipBlockHeight, after.meta.tipBlockHash, after.meta.genesisHash)

            // Replay equivalence: projection_rows equals a fresh fold from genesis.
            expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
            const refFold = refCanon(foldEventsFromGenesis(after.events))
            expect(refCanon(after.projection)).toBe(refFold)

            // Atomicity: a failed operation changes nothing.
            if (!res.ok) expect(afterView).toBe(beforeView)

            // Generation only moves through a successful rollbackTo, and then by exactly one.
            const rolledBack = kind === "rollback" && res.ok
            if (rolledBack) expect(after.meta.generation).toBe(before.meta.generation + 1)
            else expect(after.meta.generation).toBe(before.meta.generation)
            // The cursor never decreases within one generation.
            if (after.meta.generation === before.meta.generation) {
              expect(after.meta.cursor).toBeGreaterThanOrEqual(before.meta.cursor)
            }

            if (rolledBack) {
              // The rollback target lay on the checkpoint chain of the previous tip.
              const targetHeight = after.meta.tipBlockHeight
              const targetHash = after.meta.tipBlockHash
              expect(targetHeight).toBeLessThanOrEqual(before.meta.tipBlockHeight)
              const chainBefore = checkpointsBefore.get(targetHeight)
              if (chainBefore === undefined || chainBefore.hash !== targetHash) {
                throw new Error(`${context}: rollback target (${targetHeight}, ${targetHash}) is not on the previous tip's chain`)
              }
              rollbacksOk += 1
              const v = res.value as { preservedPendingIntentsCount: number }
              const afterById = new Map(after.pendingIntents.map((it) => [it.intentId, it] as const))
              // Pending intents are never lost.
              for (const it of before.pendingIntents) {
                const now = afterById.get(it.intentId)
                expect(now).toBeDefined()
                if (it.status === "pending") expect(now?.status).toBe("pending")
              }
              // Intents confirmed by rolled-back events return to pending.
              const orphanSet = new Set(prediction.kind === "ok" ? (prediction.orphanOps ?? []) : [])
              for (const it of before.pendingIntents) {
                if (it.confirmedOperationId !== undefined && orphanSet.has(it.confirmedOperationId)) {
                  const now = afterById.get(it.intentId)
                  expect(now?.status).toBe("pending")
                  expect(now?.confirmedOperationId).toBeUndefined()
                  restoredIntents += 1
                }
              }
              expect(v.preservedPendingIntentsCount).toBe(after.pendingIntents.filter((it) => it.status === "pending").length)
            }
            assertNotPolluted()
          })
        }
      } finally {
        store.close()
      }
    }

    const summary = Object.fromEntries([...outcomes].sort(([a], [b]) => (a < b ? -1 : 1)))
    console.log(`[stax-fuzz] sync-journal sqlite outcomes ${JSON.stringify(summary)} rollbacksOk=${rollbacksOk} restoredIntents=${restoredIntents}`)
    const okCount = (prefix: string) =>
      [...outcomes].filter(([k]) => k.startsWith(prefix) && k.endsWith(":ok")).reduce((acc, [, v]) => acc + v, 0)
    const failCount = (prefix: string) =>
      [...outcomes].filter(([k]) => k.startsWith(prefix) && !k.endsWith(":ok")).reduce((acc, [, v]) => acc + v, 0)
    // Liveness: each operation family both succeeds and refuses.
    expect(okCount("append-new")).toBeGreaterThan(stores)
    expect(okCount("append-dup")).toBeGreaterThan(0)
    expect(failCount("append-conflict")).toBeGreaterThan(0)
    expect(okCount("append-confirm:pending")).toBeGreaterThan(0)
    expect(failCount("append-confirm")).toBeGreaterThan(0)
    expect(okCount("enqueue-new")).toBeGreaterThan(0)
    expect(okCount("enqueue-replay")).toBeGreaterThan(0)
    expect(failCount("enqueue-conflict")).toBeGreaterThan(0)
    expect(okCount("checkpoint-linked")).toBeGreaterThan(0)
    expect(failCount("checkpoint-below-latest")).toBeGreaterThan(0)
    expect(failCount("checkpoint-unlinked")).toBeGreaterThan(0)
    expect(okCount("rollback-valid")).toBeGreaterThan(0)
    expect(okCount("rollback-genesis")).toBeGreaterThan(0)
    expect(failCount("rollback-sparse")).toBeGreaterThan(0)
    expect(failCount("rollback-wrong-hash")).toBeGreaterThan(0)
    expect(failCount("rollback-hostile-now")).toBeGreaterThan(0)
    expect(restoredIntents).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------------------------
// Part b (continued): hostile payloads for stableStringify, appendEvent and enqueueIntent
// ---------------------------------------------------------------------------------------------

class Widget {
  readonly w = 1
}

function hostileLeaf(rng: Rng): unknown {
  const choices: ReadonlyArray<() => unknown> = [
    () => Number.NaN,
    () => Number.POSITIVE_INFINITY,
    () => Number.NEGATIVE_INFINITY,
    () => undefined,
    () => () => 1,
    () => Symbol("s"),
    () => 10n,
    () => new Date(0),
    () => new Map([["k", 1]]),
    () => new Set([1]),
    () => new Number(1),
    () => new String("s"),
    () => new Uint8Array(2),
    () => Object.create({ inherited: 1 }) as unknown,
    () => new Widget(),
    () => {
      const sparse: Array<number> = [1, 2, 3]
      delete sparse[1]
      return sparse
    },
    () => {
      const sparse: Array<number> = []
      sparse.length = 2
      return sparse
    },
    () => [1, undefined, 3],
  ]
  return rng.pick(choices)()
}

function benignLeaf(rng: Rng): unknown {
  return rng.pick<() => unknown>([
    () => rng.int(-1e6, 1e6),
    () => rng.pick([0.1, -0, 1e-7, 1e21, 123.456, Number.MAX_SAFE_INTEGER, -Number.MAX_VALUE]),
    () => rng.string(6),
    () => rng.bool(),
    () => null,
  ])()
}

const HOSTILE_KEYS: ReadonlyArray<string> = ["__proto__", "constructor", "prototype"]
const BENIGN_KEYS: ReadonlyArray<string> = ["a", "b", "polluted", "toString", "valueOf", "hasOwnProperty", "0", "10", "2", "", "é", "z z", "__defineGetter__"]

interface HostileBuild {
  readonly value: unknown
}

/** Builds a random tree. `hostility` is the per-node probability of a hostile construct. */
function buildHostile(rng: Rng, hostility: number): HostileBuild {
  const completed: Array<object> = []
  const containers: Array<object> = []
  const build = (depth: number): unknown => {
    if (depth >= 4 || rng.bool(0.35)) return rng.bool(hostility) ? hostileLeaf(rng) : benignLeaf(rng)
    if (completed.length > 0 && rng.bool(0.06)) return rng.pick(completed) // shared reference (DAG, not a cycle)
    if (rng.bool(0.3)) {
      const arr: Array<unknown> = []
      const n = rng.int(0, 4)
      for (let i = 0; i < n; i++) arr.push(build(depth + 1))
      containers.push(arr)
      completed.push(arr)
      return arr
    }
    const obj = (rng.bool(0.15) ? Object.create(null) : {}) as Record<string, unknown>
    const n = rng.int(0, 4)
    for (let i = 0; i < n; i++) {
      const key = rng.bool(hostility) ? rng.pick(HOSTILE_KEYS) : rng.pick(BENIGN_KEYS)
      const child = build(depth + 1)
      // defineProperty creates an own "__proto__" key instead of invoking the prototype setter.
      Object.defineProperty(obj, key, { value: child, enumerable: rng.bool(0.9), writable: true, configurable: true })
    }
    if (rng.bool(0.05)) Object.defineProperty(obj, Symbol("hidden"), { value: 1, enumerable: true })
    containers.push(obj)
    completed.push(obj)
    return obj
  }
  const value = build(0)
  if (containers.length > 0 && rng.bool(hostility / 2)) {
    // Close a cycle back to the root (or to the container itself).
    const target = rng.pick(containers)
    const back = rng.bool(0.5) ? value : target
    if (Array.isArray(target)) target.push(back)
    else Object.defineProperty(target, "cycle", { value: back, enumerable: true, writable: true, configurable: true })
  }
  return { value }
}

function parsedJsonPollution(rng: Rng): unknown {
  return JSON.parse(
    rng.pick([
      '{"__proto__":{"polluted":"yes"}}',
      '{"a":{"__proto__":{"polluted":"yes"}}}',
      '{"constructor":{"prototype":{"polluted":"yes"}}}',
      '{"a":[{"b":{"constructor":{"prototype":{"polluted":1}}}}]}',
      '{"prototype":{"polluted":true}}',
      '{"a":1,"nested":{"deep":{"__proto__":null}}}',
    ]),
  ) as unknown
}

describe("fuzz: canonical JSON and hostile payloads", () => {
  it("stableStringify matches the reference, ignores key order, and refuses only with InvalidPayloadError", async () => {
    const rng = new Rng(FUZZ_SEED).fork(31)
    const n = iterations(2_000)
    let accepted = 0
    let refused = 0
    for (let i = 0; i < n; i++) {
      await fuzzCase("stable-stringify", i, () => {
        const hostility = rng.pick([0, 0, 0.05, 0.15, 0.4])
        const value = rng.bool(0.1) ? parsedJsonPollution(rng) : buildHostile(rng, hostility).value
        const expected = refTryCanon(value)
        let actual: string | undefined
        let thrown: unknown
        try {
          actual = stableStringify(value)
        } catch (err) {
          thrown = err
        }
        counter.tick()
        assertNotPolluted()
        if (expected === undefined) {
          if (actual !== undefined) throw new Error(`reference refuses but stableStringify returned ${actual}`)
          expect((thrown as { _tag?: string })._tag).toBe("InvalidPayloadError")
          refused += 1
          return
        }
        if (actual === undefined) {
          throw new Error(`reference accepts ${expected} but stableStringify threw ${String(reasonOf(thrown))}`)
        }
        accepted += 1
        expect(actual).toBe(expected)
        // Deterministic and independent of key insertion order at every level.
        expect(stableStringify(value)).toBe(actual)
        expect(stableStringify(reshuffle(rng, value))).toBe(actual)
        // Canonical form is a fixed point and round-trips through JSON.
        expect(stableStringify(JSON.parse(actual))).toBe(actual)
        // computeIntentActionHash binds the canonical payload, not the object identity or key order.
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          const h1 = computeIntentActionHash("swap", value as Record<string, unknown>)
          expect(h1).toBe(refActionHash("swap", actual))
          expect(computeIntentActionHash("swap", reshuffle(rng, value) as Record<string, unknown>)).toBe(h1)
          expect(computeIntentActionHash("swap", actual)).toBe(h1)
          expect(computeIntentActionHash("transfer", actual)).not.toBe(h1)
        }
      })
    }
    console.log(`[stax-fuzz] sync-journal stableStringify accepted=${accepted} refused=${refused}`)
    expect(accepted).toBeGreaterThan(n / 5)
    expect(refused).toBeGreaterThan(n / 10)
  })

  it("appendEvent and enqueueIntent canonicalize or refuse hostile payloads atomically and never pollute", async () => {
    const root = new Rng(FUZZ_SEED).fork(32)
    const batches = iterations(8)
    const perBatch = 80
    let applied = 0
    let refused = 0
    for (let b = 0; b < batches; b++) {
      const rng = root.fork(b)
      const store = openSqliteSyncStore({ path: ":memory:" })
      let height = 0
      try {
        for (let i = 0; i < perBatch; i++) {
          await fuzzCase("hostile-payload", b * perBatch + i, async () => {
            const hostility = rng.pick([0, 0.1, 0.3, 0.6])
            let payload: unknown = rng.bool(0.15) ? parsedJsonPollution(rng) : buildHostile(rng, hostility).value
            if (rng.bool(0.6) && (payload === null || typeof payload !== "object" || Array.isArray(payload))) {
              payload = { wrapped: payload }
            }
            const topOk = payload !== null && typeof payload === "object" && !Array.isArray(payload)
            const expectedJson = topOk ? refTryCanon(payload) : undefined
            const before = snapshotView(await snapshotOf(store))
            const useIntent = rng.bool(0.3)
            const res = useIntent
              ? await settle(
                  store.enqueueIntent({
                    intentId: `hi-${b}-${i}`,
                    actor: ACTORS[0] as string,
                    actionType: "swap",
                    payload: payload as Record<string, unknown>,
                    createdAtMs: 1_000 + i,
                  }),
                )
              : await settle(
                  store.appendEvent({
                    operationId: `hp-${b}-${i}`,
                    generation: 1,
                    blockHeight: height + 1,
                    blockHash: blockHash(height + 1, 0),
                    actor: ACTORS[0] as string,
                    payload: payload as Record<string, unknown>,
                    timestampMs: 1_000 + i,
                  }),
                )
            counter.tick()
            assertNotPolluted()
            const after = await snapshotOf(store)
            if (expectedJson === undefined) {
              if (res.ok) throw new Error("hostile payload was accepted although the reference refuses it")
              expect(res.tag).toBe("InvalidPayloadError")
              expect(snapshotView(after)).toBe(before)
              refused += 1
            } else {
              if (!res.ok) throw new Error(`valid payload ${expectedJson} refused with ${res.tag}: ${reasonOf(res.error)}`)
              applied += 1
              if (useIntent) {
                const it = after.pendingIntents.find((x) => x.intentId === `hi-${b}-${i}`)
                expect(it).toBeDefined()
                expect(refCanon(it?.payload)).toBe(expectedJson)
                expect(it?.actionHash).toBe(refActionHash("swap", expectedJson))
              } else {
                height += 1
                const ev = after.events[after.events.length - 1] as PersistedSyncEvent
                expect(refCanon(ev.payload)).toBe(expectedJson)
                // Stored payloads come back as null-prototype objects.
                expect(Object.getPrototypeOf(ev.payload)).toBeNull()
              }
            }
            expect(await Effect.runPromise(store.verifyReplayEquivalence())).toBe(true)
          })
        }
      } finally {
        store.close()
      }
    }
    console.log(`[stax-fuzz] sync-journal hostile-payload applied=${applied} refused=${refused}`)
    expect(applied).toBeGreaterThan(batches * 5)
    expect(refused).toBeGreaterThan(batches * 5)
  })
})

// ---------------------------------------------------------------------------------------------
// Part c: channel journal
// ---------------------------------------------------------------------------------------------

function flipHexCase(rng: Rng, hex: string): string {
  // Only the digits after "0x" change case. The "0x" prefix stays lowercase.
  let out = "0x"
  for (const ch of hex.slice(2)) out += rng.bool() ? ch.toUpperCase() : ch.toLowerCase()
  return out
}

function randomEntry(rng: Rng, openingHash: string, seq: number, prevHead: string): JournalEntry {
  return {
    openingHash,
    seq,
    prevHead,
    actor: rng.hex(20),
    payload: { seq, note: rng.pick(["open", "move", "close", "é", ""]), amount: rng.int(0, 1_000_000), list: [rng.int(0, 9)] },
    stateHash: rng.hex(32),
    signature: rng.hex(rng.int(4, 65)),
  }
}

describe("fuzz: channel journal", () => {
  it("append accepts exactly the linked entries and verifyChain holds after every step", async () => {
    const root = new Rng(FUZZ_SEED).fork(41)
    const sessions = iterations(100)
    const steps = 30
    let accepted = 0
    let refused = 0
    for (let s = 0; s < sessions; s++) {
      const rng = root.fork(s)
      const openingHash = rng.hex(32)
      const store = makeInMemoryJournalStore(openingHash)
      let head: string = openingHash
      let length = 0
      for (let i = 0; i < steps; i++) {
        await fuzzCase("journal-append", s * steps + i, async () => {
          let entry = randomEntry(rng, rng.bool(0.3) ? flipHexCase(rng, openingHash) : openingHash, length, rng.bool(0.3) ? flipHexCase(rng, head) : head)
          const fault = rng.int(0, 99)
          let mustRefuse = false
          if (fault < 8) {
            entry = { ...entry, seq: rng.pick([length + 1, length - 1, length + 5, Number.NaN, 0.5]) }
            mustRefuse = entry.seq !== length
          } else if (fault < 16) {
            entry = { ...entry, prevHead: rng.hex(32) }
            mustRefuse = true
          } else if (fault < 22) {
            entry = { ...entry, openingHash: rng.hex(32) }
            mustRefuse = true
          } else if (fault < 30) {
            entry = { ...entry, signature: rng.pick(["", "0x", "0x1234", "abcdef0123456789", "0X0123456789", "0x12345678".slice(0, 9)]) }
            mustRefuse = true
          }
          const res = await settle(store.append(entry))
          counter.tick()
          if (mustRefuse) {
            if (res.ok) throw new Error(`broken entry accepted (fault=${fault})`)
            expect(res.tag).toBe("JournalIntegrityError")
            refused += 1
          } else {
            if (!res.ok) throw new Error(`linked entry refused: ${res.tag} ${reasonOf(res.error)}`)
            accepted += 1
            expect(res.value.headHash).toBe(await hashJournalEntry(entry))
            expect(res.value.headHash).toMatch(/^0x[0-9a-f]{64}$/)
            head = res.value.headHash
            length += 1
          }
          expect(await Effect.runPromise(store.head())).toBe(head)
          const entries = await Effect.runPromise(store.entries())
          expect(entries.length).toBe(length)
          expect(await Effect.runPromise(store.verifyChain())).toBe(true)
        })
      }
    }
    expect(accepted).toBeGreaterThan(sessions * 5)
    expect(refused).toBeGreaterThan(sessions)
  })

  it("hashJournalEntry is deterministic, binds every field, and ignores hex letter case", async () => {
    const rng = new Rng(FUZZ_SEED).fork(42)
    const n = iterations(500)
    for (let i = 0; i < n; i++) {
      await fuzzCase("journal-hash", i, async () => {
        const entry = randomEntry(rng, rng.hex(32), rng.int(0, 1_000), rng.hex(32))
        const h = await hashJournalEntry(entry)
        counter.tick()
        expect(h).toMatch(/^0x[0-9a-f]{64}$/)
        expect(await hashJournalEntry({ ...entry })).toBe(h)
        const mutations: ReadonlyArray<readonly [string, JournalEntry]> = [
          ["openingHash", { ...entry, openingHash: rng.hex(32) }],
          ["seq", { ...entry, seq: entry.seq + rng.int(1, 5) }],
          ["prevHead", { ...entry, prevHead: rng.hex(32) }],
          ["actor", { ...entry, actor: rng.hex(20) }],
          ["payload", { ...entry, payload: { ...(entry.payload as Record<string, unknown>), amount: -1 } }],
          ["stateHash", { ...entry, stateHash: rng.hex(32) }],
          ["signature", { ...entry, signature: `${entry.signature}00` }],
        ]
        for (const [field, mutated] of mutations) {
          const hm = await hashJournalEntry(mutated)
          if (hm === h) throw new Error(`changing ${field} did not change the journal hash`)
        }
        const recased: JournalEntry = {
          ...entry,
          openingHash: flipHexCase(rng, entry.openingHash),
          prevHead: flipHexCase(rng, entry.prevHead),
          actor: flipHexCase(rng, entry.actor),
          stateHash: flipHexCase(rng, entry.stateHash),
          signature: flipHexCase(rng, entry.signature),
        }
        expect(await hashJournalEntry(recased)).toBe(h)
        counter.tick(mutations.length + 1)
      })
    }
  })
})
