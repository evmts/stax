import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { brotliDecompressSync, createBrotliDecompress, zstdDecompressSync } from "node:zlib"
import { Data, Effect } from "effect"
import { IntegrityMismatchError, decodeAppManifest, type AppManifest, type IntegrityHash } from "@stax/core"
import { computeSri, verifyManifest, verifyResourceBytes, type VerifyManifestOptions } from "@stax/integrity"
import { INDEX_PATH, PACK_NAME, chunkDigest, decodeIndex, deltaObject, splitChunks, type ChunkIndex } from "./format.ts"

/** Untrusted byte source. `end` is exclusive. Streams may lie, stall, truncate, or fail. */
export interface Mirror {
  readonly name: string
  readonly open: (object: string, start: number, end: number | undefined, signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>
}

export interface ReleasePin {
  readonly appName: string
  readonly manifestIntegrity: IntegrityHash
  readonly identity?: VerifyManifestOptions
}

/** Same shape as `StaxBundleRecord` in `apps/desktop`, so the `stax://` handler can serve it. */
export interface AcquiredRelease {
  readonly manifest: AppManifest
  readonly manifestIntegrity: IntegrityHash
  readonly files: ReadonlyMap<string, Uint8Array>
}

export class MirrorsExhaustedError extends Data.TaggedError("MirrorsExhaustedError")<{
  readonly object: string
  readonly failures: ReadonlyArray<string>
}> {}

export interface AcquireOptions {
  readonly mirrors: ReadonlyArray<Mirror>
  readonly pin: ReleasePin
  /** Bytes already on disk. They are untrusted too and only reused after a digest match. */
  readonly installed?: ReadonlyMap<string, Uint8Array>
  /** Verified chunks survive an interrupted acquire when the caller keeps this map. */
  readonly partial?: Map<string, Uint8Array>
  readonly concurrency?: number
  readonly stallMs?: number
  readonly maxObjectBytes?: number
}

const TASK_BYTES = 96 * 1024
const GAP_BYTES = 4 * 1024
const SLICE_BYTES = 4 * 1024
const MAX_TRANSPORT_FAILURES = 6
const MAX_CORRUPT_PER_MIRROR = 2

class Corrupt extends Error {}

/** Turns a silent mirror into a normal failure. Aborts the request when the consumer stops. */
export async function* readStream(
  mirror: Mirror, object: string, start: number, end: number | undefined, stallMs: number,
): AsyncGenerator<Uint8Array> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const bounded = <A>(work: Promise<A>): Promise<A> =>
    new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`stalled for ${stallMs} ms`))
        controller.abort()
      }, stallMs)
      work.then(resolve, reject).finally(() => clearTimeout(timer))
    })
  try {
    const iterator = (await bounded(mirror.open(object, start, end, controller.signal)))[Symbol.asyncIterator]()
    while (true) {
      const next = await bounded(iterator.next())
      if (next.done === true) return
      yield next.value
    }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function readObject(mirror: Mirror, object: string, stallMs: number, limit: number): Promise<Uint8Array> {
  const parts: Array<Uint8Array> = []
  let size = 0
  for await (const part of readStream(mirror, object, 0, undefined, stallMs)) {
    size += part.length
    if (size > limit) throw new Corrupt(`${object} is larger than ${limit} bytes`)
    parts.push(part)
  }
  return Buffer.concat(parts)
}

/** Tries mirrors in turn until `accept` succeeds. Rejected bytes never leave this function. */
async function fromAnyMirror<A>(
  mirrors: ReadonlyArray<Mirror>, object: string, stallMs: number, limit: number,
  accept: (bytes: Uint8Array) => Promise<A>,
): Promise<A> {
  const failures: Array<string> = []
  for (let round = 0; round < 3; round++) {
    for (const mirror of mirrors) {
      try {
        return await accept(await readObject(mirror, object, stallMs, limit))
      } catch (error) {
        failures.push(`${mirror.name}: ${error instanceof Error ? (error.message || error.name) : String(error)}`)
      }
    }
  }
  throw new MirrorsExhaustedError({ object, failures })
}

interface Task {
  /** Contiguous pack range as chunk ids. Gap chunks are read but are not `wanted`. */
  readonly ids: ReadonlyArray<number>
}

function plan(missing: ReadonlyArray<number>, index: ChunkIndex, offsets: ReadonlyArray<number>): Array<Task> {
  const tasks: Array<Task> = []
  let ids: Array<number> = []
  for (const id of missing) {
    const last = ids[ids.length - 1]
    const gap = last === undefined ? 0 : offsets[id]! - offsets[last + 1]!
    const span = last === undefined ? 0 : offsets[id + 1]! - offsets[ids[0]!]!
    if (last !== undefined && (gap > GAP_BYTES || span > TASK_BYTES)) {
      tasks.push({ ids })
      ids = []
    } else if (last !== undefined) {
      for (let g = last + 1; g < id; g++) ids.push(g)
    }
    ids.push(id)
  }
  if (ids.length > 0) tasks.push({ ids })
  return tasks
}

async function fetchChunks(
  index: ChunkIndex, have: Map<string, Uint8Array>, mirrors: ReadonlyArray<Mirror>, concurrency: number, stallMs: number,
  only?: ReadonlySet<number>,
): Promise<void> {
  const offsets = [0]
  for (const [, packed] of index.chunks) offsets.push(offsets[offsets.length - 1]! + packed)
  const isMissing = (id: number) => !have.has(index.chunks[id]![2])
  const queue = plan(index.chunks.map((_, id) => id).filter((id) => isMissing(id) && (only === undefined || only.has(id))), index, offsets)
  const corrupt = mirrors.map(() => new Map<number, number>())
  const penalty = mirrors.map(() => 0)
  const active = mirrors.map(() => 0)
  const transport = new Map<number, number>()
  const failures: Array<string> = []
  let fatal: unknown

  /** Verifies chunk by chunk as bytes arrive, so a bad or cut stream keeps its good prefix. */
  const run = async (task: Task, mirror: Mirror): Promise<void> => {
    let buffer = Buffer.alloc(0)
    let at = 0
    const first = task.ids[0]!
    const last = task.ids[task.ids.length - 1]!
    for await (const part of readStream(mirror, `/${PACK_NAME}`, offsets[first]!, offsets[last + 1]!, stallMs)) {
      buffer = buffer.length === 0 ? Buffer.from(part) : Buffer.concat([buffer, part])
      while (at < task.ids.length) {
        const [raw, packed, digest] = index.chunks[task.ids[at]!]!
        if (buffer.length < packed) break
        if (!have.has(digest)) {
          let bytes: Uint8Array
          try {
            bytes = brotliDecompressSync(buffer.subarray(0, packed), { maxOutputLength: raw })
          } catch {
            throw new Corrupt(`chunk ${task.ids[at]} does not decompress`)
          }
          if (bytes.length !== raw || chunkDigest(bytes) !== digest) throw new Corrupt(`chunk ${task.ids[at]} digest mismatch`)
          have.set(digest, bytes)
        }
        buffer = buffer.subarray(packed)
        at++
      }
      if (at === task.ids.length) return
    }
    throw new Error("stream ended early")
  }

  const pick = (id: number): number => {
    let best = -1
    for (let m = 0; m < mirrors.length; m++) {
      if ((corrupt[m]!.get(id) ?? 0) >= MAX_CORRUPT_PER_MIRROR) continue
      if (best < 0 || penalty[m]! * 4 + active[m]! < penalty[best]! * 4 + active[best]!) best = m
    }
    return best
  }

  const worker = async (): Promise<void> => {
    for (let task = queue.shift(); task !== undefined && fatal === undefined; task = queue.shift()) {
      const m = pick(task.ids.find(isMissing) ?? task.ids[0]!)
      if (m < 0) {
        fatal = new MirrorsExhaustedError({ object: PACK_NAME, failures })
        return
      }
      active[m]!++
      try {
        await run(task, mirrors[m]!)
      } catch (error) {
        const rest = task.ids.filter(isMissing)
        const stuck = rest[0]
        penalty[m]!++
        failures.push(`${mirrors[m]!.name}: ${error instanceof Error ? error.message : String(error)}`)
        if (stuck !== undefined) {
          if (error instanceof Corrupt) {
            corrupt[m]!.set(stuck, (corrupt[m]!.get(stuck) ?? 0) + 1)
          } else {
            const count = (transport.get(stuck) ?? 0) + 1
            transport.set(stuck, count)
            if (count >= MAX_TRANSPORT_FAILURES) {
              fatal = new MirrorsExhaustedError({ object: PACK_NAME, failures })
              return
            }
          }
          queue.unshift(...plan(rest, index, offsets))
        }
      } finally {
        active[m]!--
      }
    }
  }
  // A worker may requeue work after others have gone idle, so loop until nothing is missing.
  while (queue.length > 0 && fatal === undefined) {
    await Promise.all(Array.from({ length: concurrency }, worker))
  }
  if (fatal !== undefined) throw fatal
}

/** Resumes a cut transfer by Range on the next mirror. Ends only after exactly `size` bytes. */
async function* resuming(mirrors: ReadonlyArray<Mirror>, object: string, size: number, stallMs: number): AsyncGenerator<Uint8Array> {
  let at = 0
  let idle = 0
  for (let m = 0; at < size; m++) {
    const before = at
    try {
      for await (const part of readStream(mirrors[m % mirrors.length]!, object, at, size, stallMs)) {
        const piece = part.subarray(0, size - at)
        // Small slices matter: a decoder that hits a bad byte drops the output of that whole write.
        for (let i = 0; i < piece.length; i += SLICE_BYTES) {
          const slice = piece.subarray(i, i + SLICE_BYTES)
          at += slice.length
          yield slice
        }
      }
    } catch (error) {
      if (at === before && ++idle >= mirrors.length * 2) throw error
      continue
    }
    if (at === before && ++idle >= mirrors.length * 2) throw new Error(`${object} is shorter than ${size} bytes`)
  }
}

/** Keeps every chunk of `path` that verifies, and stops at the first one that does not. */
function harvester(index: ChunkIndex, path: string, have: Map<string, Uint8Array>) {
  const ids = index.resources[path]!
  let at = 0
  let buffer = Buffer.alloc(0)
  return (part: Uint8Array): void => {
    buffer = buffer.length === 0 ? Buffer.from(part) : Buffer.concat([buffer, part])
    while (at < ids.length) {
      const [raw, , digest] = index.chunks[ids[at]!]!
      if (buffer.length < raw) return
      const bytes = new Uint8Array(buffer.subarray(0, raw))
      if (chunkDigest(bytes) !== digest) throw new Corrupt(`${path} chunk ${at} digest mismatch`)
      if (!have.has(digest)) have.set(digest, bytes)
      buffer = buffer.subarray(raw)
      at++
    }
    if (buffer.length > 0) throw new Corrupt(`${path} is longer than its index`)
  }
}

/**
 * Picks the cheapest representation per file: delta, whole brotli stream, or pack ranges, and
 * runs them side by side. A delta or stream may fail at any point: a last pack pass over what
 * is still missing makes the result complete or fails the whole acquire.
 */
async function fetchFiles(
  index: ChunkIndex, have: Map<string, Uint8Array>, bases: ReadonlyMap<string, Uint8Array>,
  mirrors: ReadonlyArray<Mirror>, concurrency: number, stallMs: number,
): Promise<void> {
  const streams: Array<() => Promise<void>> = []
  const packed = new Set<number>()
  for (const path of Object.keys(index.resources)) {
    const missing = [...new Set(index.resources[path]!)].filter((id) => !have.has(index.chunks[id]![2]))
    const packCost = missing.reduce((n, id) => n + index.chunks[id]![1], 0)
    const wholeCost = index.whole[path]!
    let delta = -1
    index.deltas.forEach((d, n) => {
      if (d.path === path && bases.has(d.base) && (delta < 0 || d.size < index.deltas[delta]!.size)) delta = n
    })
    // Small wins are not worth a request: pack ranges of neighbouring files share one.
    if (delta >= 0 && index.deltas[delta]!.size + 1024 < Math.min(packCost, wholeCost)) {
      const { base, size } = index.deltas[delta]!
      const raw = index.resources[path]!.reduce((n, id) => n + index.chunks[id]![0], 0)
      streams.push(async () => {
        const parts: Array<Uint8Array> = []
        for await (const part of resuming(mirrors, deltaObject(delta), size, stallMs)) parts.push(part)
        harvester(index, path, have)(zstdDecompressSync(Buffer.concat(parts), { dictionary: bases.get(base)!, maxOutputLength: raw }))
      })
    } else if (wholeCost + 1024 < packCost) {
      streams.push(async () => {
        const harvest = harvester(index, path, have)
        await pipeline(Readable.from(resuming(mirrors, `${path}.br`, wholeCost, stallMs)), createBrotliDecompress(), async (source: AsyncIterable<Uint8Array>) => {
          for await (const part of source) harvest(part)
        })
      })
    } else {
      for (const id of missing) packed.add(id)
    }
  }
  const worker = async (): Promise<void> => {
    for (let next = streams.shift(); next !== undefined; next = streams.shift()) await next().catch(() => undefined)
  }
  await Promise.all([
    fetchChunks(index, have, mirrors, concurrency, stallMs, packed),
    ...Array.from({ length: concurrency }, worker),
  ])
  await fetchChunks(index, have, mirrors, concurrency, stallMs)
}

/**
 * Installs or updates one pinned release from untrusted mirrors.
 *
 * Authority is unchanged: pin -> manifest -> resource SRI, all through `@stax/integrity`. Chunk
 * digests come from an index that the manifest pins, and only decide what to download, keep, and
 * retry. Every assembled file is verified again as a whole. There is no partial or soft result.
 */
export function acquireRelease(options: AcquireOptions) {
  const { mirrors, pin } = options
  const stallMs = options.stallMs ?? 5000
  const limit = options.maxObjectBytes ?? 256 * 1024 * 1024
  return Effect.tryPromise({
    try: async (): Promise<AcquiredRelease> => {
      // Requested together with the manifest to save a round trip. Unused until its SRI matches.
      const early = readObject(mirrors[0]!, `${INDEX_PATH}.br`, stallMs, limit).catch(() => undefined)
      const manifest = await fromAnyMirror(mirrors, "/stax.json", stallMs, 4 * 1024 * 1024, async (bytes) =>
        Effect.runPromise(
          verifyManifest(decodeAppManifest(JSON.parse(new TextDecoder().decode(bytes))), pin.appName, pin.manifestIntegrity, pin.identity),
        ),
      )
      const verify = (path: string, bytes: Uint8Array) => Effect.runPromise(verifyResourceBytes(manifest, path, bytes))
      const acceptIndex = async (bytes: Uint8Array) => verify(INDEX_PATH, brotliDecompressSync(bytes, { maxOutputLength: limit }))
      const earlyBytes = await early
      const indexBytes =
        (earlyBytes && (await acceptIndex(earlyBytes).catch(() => undefined))) ??
        (await fromAnyMirror(mirrors, `${INDEX_PATH}.br`, stallMs, limit, acceptIndex))
      const index = decodeIndex(indexBytes)
      const listed = Object.keys(manifest.resources).filter((path) => path !== INDEX_PATH).sort()
      const indexed = Object.keys(index.resources).sort()
      if (listed.length !== indexed.length || listed.some((path, i) => path !== indexed[i])) {
        throw new IntegrityMismatchError({ path: INDEX_PATH, expected: "every manifest resource", actual: "different resource set" })
      }

      const have = options.partial ?? new Map<string, Uint8Array>()
      // Cached chunks are re-hashed: a damaged cache costs a download, never a wrong byte.
      for (const [digest, bytes] of have) if (chunkDigest(bytes) !== digest) have.delete(digest)
      const wanted = new Set(index.chunks.map((chunk) => chunk[2]))
      const bases = new Map<string, Uint8Array>()
      for (const bytes of options.installed?.values() ?? []) {
        if (index.deltas.length > 0) bases.set(await computeSri(bytes, "sha384"), bytes)
        for (const chunk of splitChunks(bytes, index.params)) {
          const digest = chunkDigest(chunk)
          if (wanted.has(digest)) have.set(digest, chunk)
        }
      }
      const concurrency = options.concurrency ?? 4
      await fetchFiles(index, have, bases, mirrors, concurrency, stallMs)

      const files = new Map<string, Uint8Array>([[INDEX_PATH, indexBytes]])
      for (const path of listed) {
        const parts = index.resources[path]!.map((id) => have.get(index.chunks[id]![2])!)
        files.set(path, await verify(path, new Uint8Array(Buffer.concat(parts))))
      }
      return { manifest, manifestIntegrity: pin.manifestIntegrity, files }
    },
    catch: (error) => error,
  })
}
