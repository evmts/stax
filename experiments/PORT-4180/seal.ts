import { brotliCompressSync, constants, zstdCompressSync } from "node:zlib"
import { computeSri, sealManifest, type SealManifestOptions, type SealedManifestResult } from "@stax/integrity"
import { DEFAULT_PARAMS, INDEX_PATH, PACK_NAME, chunkDigest, deltaObject, splitChunks, type ChunkEntry, type ChunkIndex, type ChunkerParams, type DeltaEntry } from "./format.ts"

export interface PublishedRelease {
  readonly sealed: SealedManifestResult
  /** Exact resource bytes, the chunk index included. */
  readonly files: ReadonlyMap<string, Uint8Array>
  /** Static objects for any HTTP server that supports Range. */
  readonly objects: ReadonlyMap<string, Uint8Array>
}

export const brotli = (bytes: Uint8Array): Uint8Array =>
  brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 11,
      [constants.BROTLI_PARAM_LGWIN]: 24,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  })

const MAX_DELTA_INPUT = 64 * 1024 * 1024

const zstdFrom = (base: Uint8Array, bytes: Uint8Array): Uint8Array =>
  zstdCompressSync(bytes, {
    dictionary: base,
    params: { [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_enableLongDistanceMatching]: 1 },
  })

/** `/assets/index-DvjUYDkX.js` and `/assets/index-dH6G4I3C.js` are the same file over time. */
const stem = (path: string): string => path.replace(/-[\w-]{8}(?=\.[a-z0-9]+$)/i, "")

/**
 * Adds a chunk index to a finished `dist` and seals it with the existing `sealManifest`.
 * The manifest schema does not change: old hosts see one more pinned JSON resource.
 */
export async function publishRelease(
  dist: ReadonlyMap<string, Uint8Array>,
  options: SealManifestOptions,
  params: ChunkerParams = DEFAULT_PARAMS,
  previous: ReadonlyArray<ReadonlyMap<string, Uint8Array>> = [],
): Promise<PublishedRelease> {
  const chunks: Array<ChunkEntry> = []
  const packed: Array<Uint8Array> = []
  const byDigest = new Map<string, number>()
  const resources: Record<string, ReadonlyArray<number>> = {}
  for (const path of [...dist.keys()].sort()) {
    if (path === INDEX_PATH) throw new Error(`${INDEX_PATH} is reserved`)
    resources[path] = splitChunks(dist.get(path)!, params).map((bytes) => {
      const digest = chunkDigest(bytes)
      const known = byDigest.get(digest)
      if (known !== undefined) return known
      const id = chunks.length
      const body = brotli(bytes)
      chunks.push([bytes.length, body.length, digest])
      packed.push(body)
      byDigest.set(digest, id)
      return id
    })
  }
  const objects = new Map<string, Uint8Array>()
  const whole: Record<string, number> = {}
  for (const [path, bytes] of dist) {
    const body = brotli(bytes)
    objects.set(`${path}.br`, body)
    whole[path] = body.length
  }
  const deltas: Array<DeltaEntry> = []
  for (const old of previous) {
    for (const [oldPath, base] of old) {
      if (oldPath === INDEX_PATH || base.length > MAX_DELTA_INPUT) continue
      for (const [path, bytes] of dist) {
        if (stem(path) !== stem(oldPath) || bytes.length > MAX_DELTA_INPUT || Buffer.from(base).equals(bytes)) continue
        const body = zstdFrom(base, bytes)
        if (body.length * 2 > whole[path]!) continue
        objects.set(deltaObject(deltas.length), body)
        deltas.push({ path, base: await computeSri(base, "sha384"), size: body.length })
      }
    }
  }
  const index: ChunkIndex = { v: 1, params, chunks, resources, whole, deltas }
  const files = new Map(dist)
  files.set(INDEX_PATH, new TextEncoder().encode(JSON.stringify(index)))
  const sealed = await sealManifest(files, options)

  objects.set("/stax.json", new TextEncoder().encode(`${sealed.manifestJson}\n`))
  objects.set(`${INDEX_PATH}.br`, brotli(files.get(INDEX_PATH)!))
  objects.set(`/${PACK_NAME}`, Buffer.concat(packed))
  return { sealed, files, objects }
}
