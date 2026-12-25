/** Comparison arms that use only today's verifier, whose unit of trust is the whole file. */
import { createHash } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { Effect } from "effect"
import { IntegrityMismatchError, NodeReadError, type AppManifest } from "@stax/core"
import { verifyResourceBytes } from "@stax/integrity"
import type { ChunkCache } from "./cache.ts"

const verify = (manifest: AppManifest, path: string, bytes: Uint8Array) => Effect.runPromise(verifyResourceBytes(manifest, path, bytes))

/** Today: `verifyResourceBytes` and `resolveStaxSchemeUri` need every byte, and a mismatch ends the attempt. */
export async function openToday(manifest: AppManifest, mirror: string, path: string): Promise<Uint8Array> {
  const response = await fetch(mirror + path)
  if (response.status !== 200) throw new NodeReadError({ method: "stax-mirror", reason: `HTTP ${response.status}` })
  return verify(manifest, path, new Uint8Array(await response.arrayBuffer()))
}

/** Best improvement without a new unit of trust: gzip transfer, mirror failover and a cache keyed by file digest. */
export async function openImproved(manifest: AppManifest, mirrors: ReadonlyArray<string>, path: string, cache: ChunkCache): Promise<Uint8Array> {
  const key = createHash("sha256").update(manifest.resources[path]!).digest("hex")
  const cached = cache.get(key)
  if (cached) return verify(manifest, path, cached)
  let mismatch: IntegrityMismatchError | undefined
  for (const mirror of mirrors) {
    try {
      const response = await fetch(mirror + path, { headers: { "x-want-gzip": "1" } })
      if (response.status !== 200) continue
      const bytes = await verify(manifest, path, gunzipSync(new Uint8Array(await response.arrayBuffer())))
      cache.put(key, bytes)
      return bytes
    } catch (error) {
      if (error instanceof IntegrityMismatchError) mismatch = error
    }
  }
  throw mismatch ?? new NodeReadError({ method: "stax-mirror", reason: `No mirror served ${path}` })
}

export const PART = 65536
export const partPath = (part: number): string => `/parts/${part}.bin`

/** Range reads without a new format: the app is built with every 64 KiB part as its own manifest resource. */
export function splitReader(manifest: AppManifest, mirrors: ReadonlyArray<string>) {
  const cache = new Map<number, Uint8Array>()
  let preferred = 0
  const part = async (at: number): Promise<Uint8Array> => {
    const cached = cache.get(at)
    if (cached) return cached
    let failure: unknown
    for (let tried = 0; tried < mirrors.length; tried++) {
      const candidate = (preferred + tried) % mirrors.length
      try {
        const bytes = await openToday(manifest, mirrors[candidate]!, partPath(at))
        preferred = candidate
        cache.set(at, bytes)
        return bytes
      } catch (error) {
        failure = error
      }
    }
    throw failure
  }
  return async (offset: number, length: number): Promise<Uint8Array> => {
    const out = new Uint8Array(length)
    for (let done = 0; done < length; ) {
      const at = offset + done
      const piece = (await part(Math.floor(at / PART))).subarray(at % PART, (at % PART) + length - done)
      out.set(piece, done)
      done += piece.length
    }
    return out
  }
}
