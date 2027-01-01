import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** Untrusted storage keyed by frame digest. The reader hashes every frame again on the way out. */
export interface ChunkCache {
  get(digest: string): Uint8Array | undefined
  put(digest: string, frame: Uint8Array): void
}

export const memoryCache = (): ChunkCache & { readonly entries: Map<string, Uint8Array> } => {
  const entries = new Map<string, Uint8Array>()
  return { entries, get: (digest) => entries.get(digest), put: (digest, frame) => void entries.set(digest, frame) }
}

let writes = 0
export const directoryCache = (root: string): ChunkCache => {
  mkdirSync(root, { recursive: true })
  return {
    get(digest) {
      try {
        return readFileSync(join(root, digest))
      } catch {
        return undefined
      }
    },
    put(digest, frame) {
      const temporary = join(root, `.${process.pid}-${writes++}`)
      writeFileSync(temporary, frame)
      renameSync(temporary, join(root, digest))
    },
  }
}
