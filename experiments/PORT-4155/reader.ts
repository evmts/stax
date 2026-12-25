import { createHash } from "node:crypto"
import { Effect } from "effect"
import { IntegrityMismatchError, NodeReadError, UnlistedResourceError, type AppManifest, type IntegrityHash } from "@stax/core"
import { parseSriAlgorithm, verifyManifest, verifyResourceBytes } from "@stax/integrity"
import type { ChunkCache } from "./cache.ts"
import { decodeFrame, decodeIndex, frameDigest, indexPath, packPath, type ChunkIndex, type ChunkRef } from "./format.ts"

export interface Fault {
  readonly mirror: string
  readonly path: string
  readonly chunk?: number
  readonly reason: string
}

export interface ReaderOptions {
  readonly manifest: AppManifest
  readonly appName: string
  readonly manifestIntegrity: IntegrityHash
  /** Base URLs in order of preference. None of them is trusted. */
  readonly mirrors: ReadonlyArray<string>
  readonly cache: ChunkCache
  readonly stallMs?: number
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Opens a sealed app from untrusted mirrors, and never returns a byte the manifest does not commit to. */
export class VerifiedReader {
  readonly faults: Fault[] = []
  private readonly indexes = new Map<string, Promise<ChunkIndex>>()
  private readonly demoted = new Set<string>()

  private constructor(private readonly options: ReaderOptions) {}

  static async open(options: ReaderOptions): Promise<VerifiedReader> {
    await Effect.runPromise(verifyManifest(options.manifest, options.appName, options.manifestIntegrity))
    return new VerifiedReader(options)
  }

  /** Verified chunks of the whole resource in order. Each is usable as soon as it is yielded. */
  async *stream(path: string): AsyncGenerator<Uint8Array> {
    const index = await this.index(path)
    const expected = this.options.manifest.resources[path]!
    const algorithm = parseSriAlgorithm(expected)!
    const whole = createHash(algorithm)
    for await (const { raw } of this.chunks(path, index, 0, index.chunks.length)) {
      whole.update(raw)
      yield raw
    }
    // The chunks are already committed. This catches a publisher whose index and resource disagree.
    const actual = `${algorithm}-${whole.digest("base64")}`
    if (actual !== expected) throw new IntegrityMismatchError({ path, expected, actual })
  }

  /** Verified bytes at an offset, fetching only the chunks that cover them. */
  async read(path: string, offset: number, length: number): Promise<Uint8Array> {
    const index = await this.index(path)
    if (offset < 0 || length < 0 || offset + length > index.rawLength) throw new RangeError("Read outside the resource")
    const out = new Uint8Array(length)
    if (length === 0) return out
    const first = locate(index, offset)
    const last = locate(index, offset + length - 1)
    for await (const { ref, raw } of this.chunks(path, index, first, last + 1)) {
      const from = Math.max(offset, ref.rawStart)
      const to = Math.min(offset + length, ref.rawStart + ref.rawLength)
      out.set(raw.subarray(from - ref.rawStart, to - ref.rawStart), from - offset)
    }
    return out
  }

  async size(path: string): Promise<number> {
    return (await this.index(path)).rawLength
  }

  private index(path: string): Promise<ChunkIndex> {
    const known = this.indexes.get(path)
    if (known) return known
    const loading = this.loadIndex(path)
    this.indexes.set(path, loading)
    loading.catch(() => this.indexes.delete(path))
    return loading
  }

  private async loadIndex(path: string): Promise<ChunkIndex> {
    const { manifest } = this.options
    for (const listed of [path, indexPath(path), packPath(path)]) {
      if (!Object.hasOwn(manifest.resources, listed)) {
        throw new UnlistedResourceError({ path: listed, appName: manifest.appName })
      }
    }
    const target = indexPath(path)
    const key = createHash("sha256").update(manifest.resources[target]!).digest("hex")
    const check = (bytes: Uint8Array) => Effect.runPromise(verifyResourceBytes(manifest, target, bytes))
    const cached = this.options.cache.get(key)
    if (cached) {
      const verified = await check(cached).catch(() => undefined)
      if (verified) return decodeIndex(verified)
    }
    let mismatch: IntegrityMismatchError | undefined
    for (const mirror of this.order()) {
      try {
        const response = await fetch(mirror + target, { signal: AbortSignal.timeout(this.stallMs) })
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
        const verified = await check(new Uint8Array(await response.arrayBuffer()))
        this.options.cache.put(key, verified)
        return decodeIndex(verified)
      } catch (error) {
        if (error instanceof IntegrityMismatchError) mismatch = error
        this.blame({ mirror, path: target, reason: error instanceof IntegrityMismatchError ? "digest mismatch" : errorText(error) })
      }
    }
    throw mismatch ?? new NodeReadError({ method: "stax-mirror", reason: `No mirror served ${target}` })
  }

  private get stallMs(): number {
    return this.options.stallMs ?? 10_000
  }

  private order(): string[] {
    const { mirrors } = this.options
    return [...mirrors.filter((m) => !this.demoted.has(m)), ...mirrors.filter((m) => this.demoted.has(m))]
  }

  private blame(fault: Fault): void {
    this.faults.push(fault)
    this.demoted.add(fault.mirror)
  }

  private cached(ref: ChunkRef): Uint8Array | undefined {
    const frame = this.options.cache.get(ref.digest)
    return frame && frameDigest(frame) === ref.digest ? frame : undefined
  }

  private async *chunks(path: string, index: ChunkIndex, from: number, to: number): AsyncGenerator<{ ref: ChunkRef; raw: Uint8Array }> {
    let at = from
    while (at < to) {
      const ref = index.chunks[at]!
      const hit = this.cached(ref)
      if (hit) {
        yield { ref, raw: decodeFrame(ref, hit) }
        at++
        continue
      }
      // One request covers a run of missing chunks.
      let end = at + 1
      while (end < to && !this.cached(index.chunks[end]!)) end++
      for await (const frame of this.fetchRun(path, index, at, end)) {
        const current = index.chunks[at]!
        this.options.cache.put(current.digest, frame)
        yield { ref: current, raw: decodeFrame(current, frame) }
        at++
      }
    }
  }

  /** Yields verified frames. A bad or silent mirror costs one chunk: the next mirror resumes from there. */
  private async *fetchRun(path: string, index: ChunkIndex, from: number, to: number): AsyncGenerator<Uint8Array> {
    const target = packPath(path)
    let next = from
    let mismatch: IntegrityMismatchError | undefined
    for (const mirror of this.order()) {
      const first = index.chunks[next]!.packStart
      const last = index.chunks[to - 1]!
      const abort = new AbortController()
      let timer = setTimeout(() => abort.abort(new Error("Mirror stalled")), this.stallMs)
      try {
        const response = await fetch(mirror + target, {
          headers: { range: `bytes=${first}-${last.packStart + last.packLength - 1}` },
          signal: abort.signal,
        })
        if ((response.status !== 206 && response.status !== 200) || !response.body) throw new Error(`HTTP ${response.status}`)
        // A mirror without range support sends the pack from the start. Skip to the wanted frame.
        let skip = response.status === 200 ? first : 0
        let pending = Buffer.alloc(0)
        for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(timer)
          timer = setTimeout(() => abort.abort(new Error("Mirror stalled")), this.stallMs)
          const dropped = Math.min(skip, part.length)
          skip -= dropped
          pending = Buffer.concat([pending, part.subarray(dropped)])
          while (next < to && pending.length >= index.chunks[next]!.packLength) {
            const ref = index.chunks[next]!
            const frame = Uint8Array.from(pending.subarray(0, ref.packLength))
            pending = pending.subarray(ref.packLength)
            const actual = frameDigest(frame)
            if (actual !== ref.digest) {
              mismatch = new IntegrityMismatchError({ path: `${target}#${next}`, expected: ref.digest, actual })
              throw mismatch
            }
            clearTimeout(timer)
            yield frame
            next++
            timer = setTimeout(() => abort.abort(new Error("Mirror stalled")), this.stallMs)
          }
          if (next === to) return
        }
        throw new Error("Mirror closed the response early")
      } catch (error) {
        this.blame({ mirror, path: target, chunk: next, reason: error === mismatch ? "digest mismatch" : errorText(error) })
      } finally {
        clearTimeout(timer)
        abort.abort()
      }
    }
    throw mismatch ?? new NodeReadError({ method: "stax-mirror", reason: `No mirror served ${target}` })
  }
}

function locate(index: ChunkIndex, offset: number): number {
  let low = 0
  let high = index.chunks.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (index.chunks[middle]!.rawStart <= offset) low = middle
    else high = middle - 1
  }
  return low
}
