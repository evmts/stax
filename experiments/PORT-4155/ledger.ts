/** The user's task: find one transaction in a ledger snapshot that ships inside a sealed explorer app. */
import { createHash } from "node:crypto"

export const RECORD = 64

export interface Transaction {
  readonly hash: string
  readonly block: number
  readonly wei: bigint
}

/** Synthetic record: 32-byte hash, 20-byte account, 8-byte amount, 4-byte block. */
function record(i: number): Buffer {
  const out = Buffer.alloc(RECORD)
  createHash("sha256").update(`tx${i}`).digest().copy(out, 0)
  createHash("sha256").update(`account${i % 5000}`).digest().copy(out, 32, 0, 20)
  out.writeBigUInt64BE(BigInt(i) * 1_000_000_007n, 52)
  out.writeUInt32BE(20_000_000 + Math.floor(i / 150), 60)
  return out
}

export const hashOf = (i: number): string => createHash("sha256").update(`tx${i}`).digest("hex")

export function ledger(count: number, order: "hash" | "block" = "hash"): Buffer {
  const records = Array.from({ length: count }, (_, i) => record(i))
  if (order === "hash") records.sort((a, b) => a.compare(b, 0, 32, 0, 32))
  return Buffer.concat(records)
}

export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>

/** Interpolation search over uniformly distributed hashes. */
export async function find(hash: string, size: number, readAt: ReadAt): Promise<Transaction | undefined> {
  const wanted = Buffer.from(hash, "hex")
  const position = (key: Buffer) => key.readUIntBE(0, 6)
  let low = 0
  let high = size / RECORD - 1
  let lowKey = 0
  let highKey = 2 ** 48
  while (low <= high) {
    const share = highKey > lowKey ? (position(wanted) - lowKey) / (highKey - lowKey) : 0
    const at = Math.min(high, Math.max(low, low + Math.floor(share * (high - low))))
    const row = Buffer.from(await readAt(at * RECORD, RECORD))
    const order = row.compare(wanted, 0, 32, 0, 32)
    if (order === 0) return { hash, block: row.readUInt32BE(60), wei: row.readBigUInt64BE(52) }
    if (order < 0) {
      low = at + 1
      lowKey = position(row)
    } else {
      high = at - 1
      highKey = position(row)
    }
  }
  return undefined
}
