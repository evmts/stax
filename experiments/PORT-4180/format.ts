import { createHash } from "node:crypto"
import { Data } from "effect"

/** Path of the chunk index. It is an ordinary resource, so the sealed manifest pins it. */
export const INDEX_PATH = "/stax.chunks.json"
/** Transport object next to the release. It is never trusted: only chunk digests are. */
export const PACK_NAME = "stax.pack"

export class MalformedIndexError extends Data.TaggedError("MalformedIndexError")<{
  readonly reason: string
}> {}

export interface ChunkerParams {
  readonly min: number
  readonly bits: number
  readonly max: number
}

/** `[rawLength, packedLength, base64 SHA-256 of the raw bytes]`, in pack order. */
export type ChunkEntry = readonly [raw: number, packed: number, digest: string]

/** A zstd frame that rebuilds one resource from an older file the user already has. */
export interface DeltaEntry {
  readonly path: string
  /** SHA-384 SRI of the exact older file. */
  readonly base: string
  readonly size: number
}

export const deltaObject = (n: number): string => `/stax.deltas/${n}`

export interface ChunkIndex {
  readonly v: 1
  readonly params: ChunkerParams
  readonly chunks: ReadonlyArray<ChunkEntry>
  readonly resources: Readonly<Record<string, ReadonlyArray<number>>>
  /** Size of each `<path>.br` object. Sizes only steer planning and bound reads. */
  readonly whole: Readonly<Record<string, number>>
  readonly deltas: ReadonlyArray<DeltaEntry>
}

export const DEFAULT_PARAMS: ChunkerParams = { min: 4096, bits: 14, max: 131072 }

export const chunkDigest = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("base64")

// Rolling-hash constants for choosing cut points. This is not a security function: a bad cut
// point can only cost bandwidth, because every chunk is authenticated by its SHA-256 digest.
const GEAR = (() => {
  const table = new Uint32Array(256)
  let state = 0x57a8_4180
  for (let i = 0; i < 256; i++) {
    state = (state + 0x9e37_79b9) >>> 0
    let x = state
    x = Math.imul(x ^ (x >>> 16), 0x85eb_ca6b)
    x = Math.imul(x ^ (x >>> 13), 0xc2b2_ae35)
    table[i] = (x ^ (x >>> 16)) >>> 0
  }
  return table
})()

/** Splits at positions chosen by content, so an insertion only disturbs nearby chunks. */
export function splitChunks(bytes: Uint8Array, params: ChunkerParams): Array<Uint8Array> {
  const out: Array<Uint8Array> = []
  const shift = 32 - params.bits
  let start = 0
  while (start < bytes.length) {
    const hardEnd = Math.min(bytes.length, start + params.max)
    let end = Math.min(bytes.length, start + params.min)
    // The top bits of the hash depend on the last 32 bytes only, so cut points re-align.
    let hash = 0
    for (let i = Math.max(start, end - 32); i < end; i++) hash = ((hash << 1) + GEAR[bytes[i]!]!) >>> 0
    while (end < hardEnd && hash >>> shift !== 0) {
      hash = ((hash << 1) + GEAR[bytes[end]!]!) >>> 0
      end++
    }
    out.push(bytes.subarray(start, end))
    start = end
  }
  return out
}

const isInt = (x: unknown, min: number, max: number): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= min && x <= max

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x)

/** Strict decoder. The index is already pinned, so a failure here is a publisher error. */
export function decodeIndex(bytes: Uint8Array): ChunkIndex {
  const bad = (reason: string): never => {
    throw new MalformedIndexError({ reason })
  }
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    return bad("not UTF-8 JSON")
  }
  if (!isRecord(raw) || raw["v"] !== 1) return bad("unsupported version")
  const p = raw["params"]
  if (!isRecord(p)) return bad("missing params")
  const { min, bits, max } = p
  if (!isInt(min, 64, 1 << 20) || !isInt(bits, 6, 20) || !isInt(max, min, 1 << 22)) return bad("params out of range")
  const chunksIn = raw["chunks"]
  if (!Array.isArray(chunksIn)) return bad("missing chunks")
  const chunks = chunksIn.map((c: unknown): ChunkEntry => {
    if (!Array.isArray(c) || c.length !== 3) return bad("bad chunk")
    const [r, k, d] = c as ReadonlyArray<unknown>
    if (!isInt(r, 1, max) || !isInt(k, 1, 2 * max + 1024)) return bad("chunk size out of range")
    if (typeof d !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(d)) return bad("bad chunk digest")
    return [r, k, d]
  })
  const resourcesIn = raw["resources"]
  if (!isRecord(resourcesIn)) return bad("missing resources")
  const resources: Record<string, ReadonlyArray<number>> = Object.create(null)
  for (const [path, ids] of Object.entries(resourcesIn)) {
    if (!Array.isArray(ids) || !ids.every((n: unknown) => isInt(n, 0, chunks.length - 1))) return bad(`bad chunk list for ${path}`)
    resources[path] = ids as ReadonlyArray<number>
  }
  const wholeIn = raw["whole"]
  if (!isRecord(wholeIn)) return bad("missing whole sizes")
  const whole: Record<string, number> = Object.create(null)
  for (const path of Object.keys(resources)) {
    const size = wholeIn[path]
    if (!isInt(size, 0, 1 << 30)) return bad(`bad size for ${path}`)
    whole[path] = size
  }
  const deltasIn = raw["deltas"]
  if (!Array.isArray(deltasIn)) return bad("missing deltas")
  const deltas = deltasIn.map((d: unknown): DeltaEntry => {
    if (!isRecord(d)) return bad("bad delta")
    const { path, base, size } = d
    if (typeof path !== "string" || !Object.hasOwn(resources, path)) return bad("delta for unknown path")
    if (typeof base !== "string" || !/^sha384-[A-Za-z0-9+/]{64}$/.test(base)) return bad("bad delta base")
    if (!isInt(size, 1, 1 << 30)) return bad("bad delta size")
    return { path, base, size }
  })
  return { v: 1, params: { min, bits, max }, chunks, resources, whole, deltas }
}
