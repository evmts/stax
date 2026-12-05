import { Context, Effect, Layer, Semaphore } from "effect"
import { SyncFencingError } from "@stax/core"

export interface SyncEvent<TPayload = unknown> {
  readonly cursor: number
  readonly generation: number
  readonly actor: string
  readonly payload: TPayload
  readonly timestampMs: number
}

export interface SyncState<TProjection> {
  readonly generation: number
  readonly cursor: number
  readonly projection: TProjection
  readonly events: ReadonlyArray<SyncEvent>
}

export type SyncProjector<TProjection, TPayload> = (
  state: TProjection,
  event: SyncEvent<TPayload>,
) => TProjection

export interface SyncTransport {
  readonly publish: (event: SyncEvent) => Effect.Effect<void>
  readonly pullSince: (cursor: number) => Effect.Effect<ReadonlyArray<SyncEvent>>
}

/**
 * Pure event-sourced step with strict `(cursor, generation)` fencing:
 * - Rejects non-safe-integer cursor/generation values
 * - Rejects stale generation (< current generation)
 * - Allows epoch fence advancement (generation > current) only when cursor advances monotonically
 * - Within the same generation, requires strictly monotonic next cursor (`event.cursor === state.cursor + 1`)
 */
export function applyFencedEvent<TProjection, TPayload>(
  state: SyncState<TProjection>,
  event: SyncEvent<TPayload>,
  projector: SyncProjector<TProjection, TPayload>,
): Effect.Effect<SyncState<TProjection>, SyncFencingError> {
  if (!Number.isSafeInteger(event.generation) || !Number.isSafeInteger(event.cursor)) {
    return Effect.fail(
      new SyncFencingError({
        expectedGeneration: state.generation,
        actualGeneration: event.generation,
        expectedCursor: state.cursor + 1,
        actualCursor: event.cursor,
        reason: "Generation and cursor must be safe integers",
      }),
    )
  }

  if (event.generation < state.generation) {
    return Effect.fail(
      new SyncFencingError({
        expectedGeneration: state.generation,
        actualGeneration: event.generation,
        expectedCursor: state.cursor + 1,
        actualCursor: event.cursor,
        reason: "Stale generation rejected by fencing token",
      }),
    )
  }

  if (event.generation === state.generation && event.cursor !== state.cursor + 1) {
    return Effect.fail(
      new SyncFencingError({
        expectedGeneration: state.generation,
        actualGeneration: event.generation,
        expectedCursor: state.cursor + 1,
        actualCursor: event.cursor,
        reason: "Out-of-order or duplicate cursor in current generation",
      }),
    )
  }

  if (event.generation > state.generation && event.cursor <= state.cursor) {
    return Effect.fail(
      new SyncFencingError({
        expectedGeneration: event.generation,
        actualGeneration: event.generation,
        expectedCursor: state.cursor + 1,
        actualCursor: event.cursor,
        reason: "Generation bump must advance cursor monotonically",
      }),
    )
  }

  const nextProjection = projector(state.projection, event)
  return Effect.succeed({
    generation: event.generation,
    cursor: event.cursor,
    projection: nextProjection,
    events: [...state.events, event],
  })
}

export interface SyncServiceShape {
  readonly state: () => Effect.Effect<SyncState<Readonly<Record<string, unknown>>>>
  readonly append: (event: SyncEvent<Readonly<Record<string, unknown>>>) => Effect.Effect<
    SyncState<Readonly<Record<string, unknown>>>,
    SyncFencingError
  >
  readonly advanceGeneration: () => Effect.Effect<number>
}

export class SyncService extends Context.Service<SyncService, SyncServiceShape>()(
  "@stax/services/SyncService",
) {}

const kvProjector: SyncProjector<
  Readonly<Record<string, unknown>>,
  Readonly<Record<string, unknown>>
> = (acc, event) => ({ ...acc, ...event.payload })

export function makeInMemorySyncService(transport?: SyncTransport): SyncServiceShape {
  const semaphore = Semaphore.makeUnsafe(1)
  let current: SyncState<Readonly<Record<string, unknown>>> = {
    generation: 1,
    cursor: 0,
    projection: {},
    events: [],
  }

  return {
    state: () => Effect.sync(() => current),

    append: (event) =>
      semaphore.withPermits(1)(
        Effect.gen(function* () {
          const next = yield* applyFencedEvent(current, event, kvProjector)
          if (transport) {
            yield* transport.publish(event)
          }
          current = next
          return current
        }),
      ),

    advanceGeneration: () =>
      semaphore.withPermits(1)(
        Effect.sync(() => {
          current = { ...current, generation: current.generation + 1 }
          return current.generation
        }),
      ),
  }
}

export const SyncServiceMemory: Layer.Layer<SyncService> = Layer.sync(SyncService, () =>
  makeInMemorySyncService(),
)
