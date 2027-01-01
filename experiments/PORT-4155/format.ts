/**
 * Chunk index and pack format.
 *
 * A sealed resource `P` gains two sibling resources: `/stax-chunks<P>.idx` and `/stax-chunks<P>.pack`.
 * Both are ordinary entries of the closed `stax.json` map, so the existing manifest digest commits to
 * every chunk digest. Schema version 1 is unchanged and a host without this code still opens `P` whole.
 */
import { createHash } from "node:crypto"
import { deflateRawSync, inflateRawSync } from "node:zlib"

export const MAX_CHUNK = 256 * 1024
const MAGIC = 0x53584331 // "SXC1"
const HEADER = 16
const ENTRY = 40

export interface ChunkRef {
  /** Offset and length in the original resource. */
  readonly rawStart: number
  readonly rawLength: number
  /** Offset and length of the stored frame in the pack. */
  readonly packStart: number
  readonly packLength: number
  /** SHA-256 of the stored frame, checked before any decompression. */
  readonly digest: string
}

export interface ChunkIndex {
  readonly rawLength: number
  readonly packLength: number
  readonly chunks: ReadonlyArray<ChunkRef>
}

export const indexPath = (path: string): string => `/stax-chunks${path}.idx`
export const packPath = (path: string): string => `/stax-chunks${path}.pack`
export const frameDigest = (frame: Uint8Array): string => createHash("sha256").update(frame).digest("hex")

export type Boundaries = { readonly kind: "content"; readonly bits: number } | { readonly kind: "fixed"; readonly size: number }

/** Small files get finer chunks, because an update then costs less. */
export const defaultBoundaries = (size: number): Boundaries => ({ kind: "content", bits: size < 4 << 20 ? 13 : 16 })

const GEAR = (() => {
  const table = new Uint32Array(256)
  let state = 0x4155
  for (let i = 0; i < 256; i++) {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    table[i] = (t ^ (t >>> 14)) >>> 0
  }
  return table
})()

/** Cut points depend on the last 32 bytes only, so an insertion disturbs its neighborhood, not the tail. */
export function cut(bytes: Uint8Array, boundaries: Boundaries): number[] {
  const ends: number[] = []
  if (boundaries.kind === "fixed") {
    for (let at = boundaries.size; at < bytes.length; at += boundaries.size) ends.push(at)
    if (bytes.length > 0) ends.push(bytes.length)
    return ends
  }
  const min = 1 << (boundaries.bits - 2)
  const max = Math.min(MAX_CHUNK, 1 << (boundaries.bits + 2))
  const shift = 32 - boundaries.bits
  let start = 0
  while (start < bytes.length) {
    const limit = Math.min(start + max, bytes.length)
    let at = Math.min(start + min, limit)
    let hash = 0
    while (at < limit) {
      hash = ((hash << 1) + GEAR[bytes[at++]!]!) | 0
      if (hash >>> shift === 0) break
    }
    ends.push(at)
    start = at
  }
  return ends
}

export function encode(bytes: Uint8Array, boundaries = defaultBoundaries(bytes.length)): { index: Uint8Array; pack: Uint8Array } {
  const ends = cut(bytes, boundaries)
  const frames: Buffer[] = []
  const index = Buffer.alloc(HEADER + ends.length * ENTRY)
  index.writeUInt32BE(MAGIC, 0)
  index.writeUInt32BE(ends.length, 4)
  index.writeBigUInt64BE(BigInt(bytes.length), 8)
  let start = 0
  ends.forEach((end, i) => {
    const raw = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start)
    const deflated = deflateRawSync(raw, { level: 9 })
    const frame = deflated.length < raw.length ? deflated : raw
    frames.push(frame)
    const at = HEADER + i * ENTRY
    index.write(frameDigest(frame), at, "hex")
    index.writeUInt32BE(raw.length, at + 32)
    index.writeUInt32BE(frame.length, at + 36)
    start = end
  })
  return { index, pack: Buffer.concat(frames) }
}

/** Call this only with index bytes that already passed `verifyResourceBytes`. Still rejects bad shapes. */
export function decodeIndex(bytes: Uint8Array): ChunkIndex {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.length < HEADER || view.readUInt32BE(0) !== MAGIC) throw new RangeError("Not a chunk index")
  const count = view.readUInt32BE(4)
  if (view.length !== HEADER + count * ENTRY) throw new RangeError("Chunk index length disagrees with its count")
  const chunks: ChunkRef[] = []
  let rawStart = 0
  let packStart = 0
  for (let at = HEADER; at < view.length; at += ENTRY) {
    const rawLength = view.readUInt32BE(at + 32)
    const packLength = view.readUInt32BE(at + 36)
    if (rawLength === 0 || rawLength > MAX_CHUNK || packLength === 0 || packLength > rawLength) {
      throw new RangeError("Chunk length out of bounds")
    }
    chunks.push({ rawStart, rawLength, packStart, packLength, digest: view.toString("hex", at, at + 32) })
    rawStart += rawLength
    packStart += packLength
  }
  if (BigInt(rawStart) !== view.readBigUInt64BE(8)) throw new RangeError("Chunk lengths disagree with the resource length")
  return { rawLength: rawStart, packLength: packStart, chunks }
}

export function decodeFrame(chunk: ChunkRef, frame: Uint8Array): Uint8Array {
  if (chunk.packLength === chunk.rawLength) return frame
  const raw = inflateRawSync(frame, { maxOutputLength: chunk.rawLength })
  if (raw.length !== chunk.rawLength) throw new RangeError("Decoded chunk length disagrees with the index")
  return raw
}
