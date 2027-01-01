/**
 * Shared vocabulary for the SyncJournal conformance certificate.
 *
 * `StaxFormal.SyncJournal` (Lean) is the authority. Nothing in this file decides whether an
 * operation is accepted: it only turns a small symbolic action into concrete arguments, based on a
 * state that Lean printed.
 */

export type Op = "a" | "b" | "c"
export type Pay = "x" | "y"

export type Action =
  /** Next event in a new block, or an exact-coordinate redelivery when `op` is already journaled. */
  | { readonly kind: "deliver"; readonly op: Op; readonly pay: Pay; readonly gen: -1 | 0 | 1 }
  /** Fresh event that shares the tip block. */
  | { readonly kind: "sameBlock"; readonly op: Op }
  /** Journaled operation, same payload, but claimed to be in a new block. */
  | { readonly kind: "relocate"; readonly op: Op }
  /** Fresh event that claims the current cursor again, from a competing block. */
  | { readonly kind: "staleCursor"; readonly op: Op }
  /** Reorg that drops the newest `drop` blocks. `-1` asks for a target above the tip. */
  | { readonly kind: "rollback"; readonly drop: -1 | 0 | 1 | 2 | 3 }
  | { readonly kind: "intent"; readonly id: "p" | "q" }

const OPS: ReadonlyArray<Op> = ["a", "b", "c"]

export const ACTIONS: ReadonlyArray<Action> = [
  ...OPS.flatMap((op) =>
    (["x", "y"] as const).flatMap((pay) =>
      ([0, -1, 1] as const).map((gen): Action => ({ kind: "deliver", op, pay, gen })),
    ),
  ),
  ...OPS.map((op): Action => ({ kind: "sameBlock", op })),
  ...OPS.map((op): Action => ({ kind: "relocate", op })),
  ...OPS.map((op): Action => ({ kind: "staleCursor", op })),
  ...([0, 1, 2, 3, -1] as const).map((drop): Action => ({ kind: "rollback", drop })),
  { kind: "intent", id: "p" },
  { kind: "intent", id: "q" },
]

export const GENESIS = "G"

export interface SpecEvent {
  readonly cursor: number
  readonly op: Op
  readonly pay: Pay
  readonly block: string
}

export interface SpecState {
  readonly cursor: number
  readonly generation: number
  readonly head: string
  readonly events: ReadonlyArray<SpecEvent>
  readonly intents: ReadonlyArray<string>
}

/** Concrete arguments, identical for the Lean oracle and for an implementation adapter. */
export type Concrete =
  | {
      readonly kind: "append"
      readonly op: Op
      readonly pay: Pay
      readonly cursor: number
      readonly generation: number
      readonly block: string
      /** First cursor of the block. Blocks are ordered by it, so adapters use it as the height. */
      readonly height: number
    }
  | { readonly kind: "rollback"; readonly cursor: number; readonly height: number; readonly block: string }
  | { readonly kind: "intent"; readonly id: string }

const blockName = (firstCursor: number, generation: number): string => `B${firstCursor}g${generation}`

function heightOf(state: SpecState, block: string): number {
  return state.events.find((e) => e.block === block)?.cursor ?? 0
}

/** Returns `undefined` when the action has no meaning in `state` (for example no such block). */
export function concretize(state: SpecState, action: Action): Concrete | undefined {
  const next = state.cursor + 1
  const fresh = blockName(next, state.generation)
  const recorded = (op: Op) => state.events.find((e) => e.op === op)
  const append = (op: Op, pay: Pay, cursor: number, generation: number, block: string, height: number): Concrete => ({
    kind: "append", op, pay, cursor, generation, block, height,
  })
  switch (action.kind) {
    case "deliver": {
      const generation = state.generation + action.gen
      const prior = recorded(action.op)
      return prior === undefined
        ? append(action.op, action.pay, next, generation, fresh, next)
        : append(action.op, action.pay, prior.cursor, generation, prior.block, heightOf(state, prior.block))
    }
    case "sameBlock":
      return recorded(action.op) !== undefined || state.events.length === 0
        ? undefined
        : append(action.op, "x", next, state.generation, state.head, heightOf(state, state.head))
    case "relocate": {
      const prior = recorded(action.op)
      return prior === undefined ? undefined : append(action.op, prior.pay, next, state.generation, fresh, next)
    }
    case "staleCursor":
      return recorded(action.op) !== undefined
        ? undefined
        : append(action.op, "x", state.cursor, state.generation, "FORK", heightOf(state, state.head))
    case "rollback": {
      if (action.drop === -1) return { kind: "rollback", cursor: next, height: next, block: "FORK" }
      const blocks = [...new Set(state.events.map((e) => e.block))]
      if (action.drop > blocks.length) return undefined
      const target = blocks[blocks.length - 1 - action.drop]
      if (target === undefined) return { kind: "rollback", cursor: 0, height: 0, block: GENESIS }
      const last = state.events.filter((e) => e.block === target).at(-1)
      return { kind: "rollback", cursor: last?.cursor ?? 0, height: heightOf(state, target), block: target }
    }
    case "intent":
      return { kind: "intent", id: action.id }
  }
}

export function showAction(state: SpecState, action: Action): string {
  const c = concretize(state, action)
  if (c === undefined) return `${action.kind} (disabled)`
  switch (c.kind) {
    case "append":
      return `append op=${c.op} payload=${c.pay} cursor=${c.cursor} generation=${c.generation} block=${c.block}  [${action.kind}]`
    case "rollback":
      return `rollback to cursor=${c.cursor} block=${c.block}`
    case "intent":
      return `enqueue intent ${c.id}`
  }
}

export type SpecRefusal = "staleGeneration" | "nonMonotonicCursor" | "payloadConflict" | "invalidRollbackTarget"
export const REFUSALS: ReadonlyArray<SpecRefusal> = [
  "staleGeneration", "nonMonotonicCursor", "payloadConflict", "invalidRollbackTarget",
]

/**
 * Edge encoding, one integer per action:
 *   -1        disabled in this state
 *   -2 - i    Lean refused with REFUSALS[i]
 *   n >= 0    Lean accepted and moved to state n
 */
export const DISABLED = -1
export const refusalCode = (r: SpecRefusal): number => -2 - REFUSALS.indexOf(r)
export const refusalOf = (code: number): SpecRefusal | undefined => REFUSALS[-2 - code]
