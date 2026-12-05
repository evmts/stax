import { Context, Effect, Layer } from "effect"
import { VfsError } from "@stax/core"

export interface VfsSnapshotId {
  readonly id: string
  readonly createdAtMs: number
}

export interface VfsServiceShape {
  readonly readFile: (path: string) => Effect.Effect<Uint8Array, VfsError>
  readonly writeFile: (path: string, bytes: Uint8Array) => Effect.Effect<void, VfsError>
  readonly deleteFile: (path: string) => Effect.Effect<void, VfsError>
  readonly list: (prefix?: string) => Effect.Effect<ReadonlyArray<string>>
  readonly snapshot: () => Effect.Effect<VfsSnapshotId>
  readonly revert: (snapshotId: VfsSnapshotId) => Effect.Effect<void, VfsError>
  readonly forkOverlay: () => Effect.Effect<VfsServiceShape>
}

export class VfsService extends Context.Service<VfsService, VfsServiceShape>()(
  "@stax/services/VfsService",
) {}

function normalizePath(raw: string): string | undefined {
  if (!raw.startsWith("/") || raw.includes("..") || raw.includes("\0")) return undefined
  return raw.replace(/\/+/g, "/")
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes)
}

/**
 * Copy-on-Write in-memory Virtual Filesystem implementing the Stax VFS port
 * (same interface backed by browser OPFS, Electrobun FS, or sfs_core.wasm).
 */
export function makeCowVfs(parent?: ReadonlyMap<string, Uint8Array>): VfsServiceShape {
  const base = parent ?? new Map<string, Uint8Array>()
  const overlay = new Map<string, Uint8Array | null>()
  const snapshots = new Map<string, Map<string, Uint8Array | null>>()
  let snapSeq = 0

  const materialize = (): Map<string, Uint8Array> => {
    const merged = new Map<string, Uint8Array>()
    for (const [k, v] of base) merged.set(k, cloneBytes(v))
    for (const [k, v] of overlay) {
      if (v === null) merged.delete(k)
      else merged.set(k, cloneBytes(v))
    }
    return merged
  }

  return {
    readFile: (rawPath) =>
      Effect.gen(function* () {
        const path = normalizePath(rawPath)
        if (!path) {
          return yield* Effect.fail(new VfsError({ path: rawPath, reason: "Invalid VFS path" }))
        }
        if (overlay.has(path)) {
          const val = overlay.get(path)
          if (val === null || val === undefined) {
            return yield* Effect.fail(new VfsError({ path, reason: "File not found (deleted in overlay)" }))
          }
          return cloneBytes(val)
        }
        const inherited = base.get(path)
        if (!inherited) {
          return yield* Effect.fail(new VfsError({ path, reason: "File not found" }))
        }
        return cloneBytes(inherited)
      }),

    writeFile: (rawPath, bytes) =>
      Effect.gen(function* () {
        const path = normalizePath(rawPath)
        if (!path) {
          return yield* Effect.fail(new VfsError({ path: rawPath, reason: "Invalid VFS path" }))
        }
        overlay.set(path, cloneBytes(bytes))
      }),

    deleteFile: (rawPath) =>
      Effect.gen(function* () {
        const path = normalizePath(rawPath)
        if (!path) {
          return yield* Effect.fail(new VfsError({ path: rawPath, reason: "Invalid VFS path" }))
        }
        overlay.set(path, null)
      }),

    list: (prefix = "/") =>
      Effect.sync(() => {
        const merged = materialize()
        return [...merged.keys()].filter((p) => p.startsWith(prefix)).sort()
      }),

    snapshot: () =>
      Effect.sync(() => {
        const id = `snap-${++snapSeq}`
        const copy = new Map<string, Uint8Array | null>()
        for (const [k, v] of overlay) copy.set(k, v === null ? null : cloneBytes(v))
        snapshots.set(id, copy)
        return { id, createdAtMs: Date.now() }
      }),

    revert: (snapshotId) =>
      Effect.gen(function* () {
        const saved = snapshots.get(snapshotId.id)
        if (!saved) {
          return yield* Effect.fail(
            new VfsError({ path: "/", reason: `Unknown snapshot ${snapshotId.id}` }),
          )
        }
        overlay.clear()
        for (const [k, v] of saved) overlay.set(k, v === null ? null : cloneBytes(v))
      }),

    forkOverlay: () => Effect.sync(() => makeCowVfs(materialize())),
  }
}

export const VfsServiceMemory: Layer.Layer<VfsService> = Layer.sync(VfsService, () => makeCowVfs())
