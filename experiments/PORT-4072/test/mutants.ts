/** Seeded regressions of `packages/services/src/sqlite-sync.ts`. Each `from` must occur in the source. */
export interface Mutant {
  readonly id: string
  readonly from: string
  readonly to: string
  /** Set when the certificate cannot see the regression, with the reason. */
  readonly blindSpot?: string
}

export const MUTANTS: ReadonlyArray<Mutant> = [
  { id: "rollback-keeps-generation", from: "const newGeneration = meta.generation + 1", to: "const newGeneration = meta.generation" },
  { id: "rollback-off-by-one-events", from: `"DELETE FROM events WHERE block_height > ?"`, to: `"DELETE FROM events WHERE block_height > ? + 1"` },
  { id: "rollback-deletes-ancestor-block", from: `"DELETE FROM events WHERE block_height > ?"`, to: `"DELETE FROM events WHERE block_height >= max(?, 1)"` },
  { id: "rollback-skips-projection-reset", from: `this.db.exec("DELETE FROM projection_rows")`, to: "" },
  { id: "rollback-keeps-orphan-checkpoints", from: `"DELETE FROM block_checkpoints WHERE block_height > ?"`, to: `"DELETE FROM block_checkpoints WHERE block_height > ? + 1"` },
  { id: "rollback-drops-pending-intents", from: `this.db.exec("DELETE FROM projection_rows")`, to: `this.db.exec("DELETE FROM projection_rows"); this.db.exec("DELETE FROM pending_intents WHERE status = 'pending'")` },
  { id: "rollback-cursor-from-count", from: "remainingEvents.length > 0 ? remainingEvents[remainingEvents.length - 1]!.cursor : 0", to: "Math.max(0, meta.cursor - rolledBackCount - (rolledBackCount > 1 ? 1 : 0))" },
  { id: "stale-generation-accepted", from: "if (input.generation !== meta.generation) {", to: "if (input.generation > meta.generation) {" },
  { id: "future-generation-adopted", from: "if (input.generation !== meta.generation) {", to: "if (input.generation < meta.generation) {" },
  { id: "duplicate-ignores-payload", from: "const payloadMatches = String(existing.payload_json) === incomingPayloadJson", to: "const payloadMatches = true" },
  { id: "duplicate-ignores-block", from: "const hashMatches = String(existing.block_hash) === input.blockHash", to: "const hashMatches = true",
    blindSpot: "Lean compares only the payload of a duplicate, so it has no verdict on the block hash" },
  { id: "null-payload-value-not-deleted", from: "del.run(k)", to: "void del" },
  { id: "projection-rebuilt-newest-first", from: "for (const ev of remainingEvents) {", to: "for (const ev of [...remainingEvents].reverse()) {" },
  { id: "tip-hash-not-rewound", from: ".run(newCursor, newGeneration, ancestorBlockHeight, ancestorBlockHash, updatedAt)", to: ".run(newCursor, newGeneration, ancestorBlockHeight, rolledBackCount > 1 ? meta.tipBlockHash : ancestorBlockHash, updatedAt)" },
  { id: "second-reorg-keeps-generation", from: "const newGeneration = meta.generation + 1", to: "const newGeneration = Math.min(meta.generation + 1, 2)" },
  { id: "intent-lost-on-second-reorg", from: `this.db.exec("DELETE FROM projection_rows")`, to: `this.db.exec("DELETE FROM projection_rows"); if (meta.generation > 1) this.db.exec("DELETE FROM pending_intents")` },
  // Second round, written after the first had shown that the existing suites catch all of it. These
  // faults need two conditions at once.
  { id: "i-noop-reorg-keeps-generation", from: "const newGeneration = meta.generation + 1", to: "const newGeneration = rolledBackCount === 0 ? meta.generation : meta.generation + 1" },
  { id: "i-reorg-leaves-second-event-of-block", from: `"DELETE FROM events WHERE block_height > ?"`, to: `"DELETE FROM events WHERE block_height > ? AND cursor NOT IN (SELECT max(cursor) FROM events GROUP BY block_height HAVING count(*) > 1)"` },
  { id: "i-redelivery-after-reorg-refused", from: "if (!payloadMatches || !heightMatches || !hashMatches) {", to: "if (!payloadMatches || !heightMatches || !hashMatches || Number(existing.generation) !== input.generation) {" },
  { id: "i-deep-genesis-reorg-keeps-projection", from: `this.db.exec("DELETE FROM projection_rows")`, to: `if (ancestorBlockHeight > 0 || rolledBackCount < 3) this.db.exec("DELETE FROM projection_rows")` },
  { id: "i-genesis-reorg-drops-intents", from: `this.db.exec("DELETE FROM projection_rows")`, to: `this.db.exec("DELETE FROM projection_rows"); if (ancestorBlockHeight === 0) this.db.exec("DELETE FROM pending_intents")` },
  { id: "i-third-reorg-keeps-generation", from: "const newGeneration = meta.generation + 1", to: "const newGeneration = Math.min(meta.generation + 1, 3)" },
  { id: "i-cursor-from-block-height", from: "remainingEvents.length > 0 ? remainingEvents[remainingEvents.length - 1]!.cursor : 0", to: "Math.min(ancestorBlockHeight, meta.cursor)" },
  { id: "i-shared-block-refused-after-reorg", from: "if (input.blockHeight < meta.tipBlockHeight) {", to: "if (input.blockHeight < meta.tipBlockHeight || (meta.generation > 1 && input.blockHeight === meta.tipBlockHeight)) {" },
]

export function mutate(source: string, m: Mutant): string {
  if (!source.includes(m.from)) throw new Error(`mutant ${m.id} no longer applies`)
  return source.replace(m.from, () => m.to)
}
