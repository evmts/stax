import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { brotliDecompressSync, zstdDecompressSync } from "node:zlib"
import { Effect } from "effect"
import { decodeAppManifest } from "@stax/core"
import { computeSri, verifyManifest, verifyResourceBytes } from "@stax/integrity"
import { deltaObject, type DeltaEntry } from "./format.ts"
import { readStream, type AcquiredRelease, type Mirror, type ReleasePin } from "./acquire.ts"

/** One downstream link shared by every mirror, so extra mirrors never add bandwidth. */
export class Link {
  private freeAt = 0
  constructor(readonly bytesPerSecond: number, readonly rttMs: number) {}
  async send(bytes: number): Promise<void> {
    const now = performance.now()
    this.freeAt = Math.max(now, this.freeAt) + (bytes / this.bytesPerSecond) * 1000
    const wait = this.freeAt - now
    if (wait > 1) await new Promise((r) => setTimeout(r, wait))
  }
}

export interface Faults {
  /** Flip one bit in the Nth body byte this mirror sends, and every N bytes after that. */
  readonly corruptEvery?: number
  /** Cut the connection after this many body bytes of a response. */
  readonly cutAfter?: number
  /** Send nothing at all after accepting the request. */
  readonly stall?: boolean
}

export interface TestMirror {
  readonly url: string
  readonly stats: { bytes: number; requests: number }
  readonly close: () => void
}

export async function serveMirror(
  objects: ReadonlyMap<string, Uint8Array>, link: Link, faults: Faults = {},
): Promise<TestMirror> {
  const stats = { bytes: 0, requests: 0 }
  let counter = 0
  const server = createServer((req, res) => {
    void (async () => {
      stats.requests++
      const body = objects.get(req.url ?? "")
      await new Promise((r) => setTimeout(r, link.rttMs))
      if (body === undefined) return void res.writeHead(404).end()
      if (faults.stall === true) return
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "")
      const start = range ? Number(range[1]) : 0
      const end = range?.[2] ? Math.min(body.length, Number(range[2]) + 1) : body.length
      res.writeHead(range ? 206 : 200, { "content-length": end - start, "content-type": "application/octet-stream" })
      for (let at = start; at < end && !res.destroyed; at += 4096) {
        if (faults.cutAfter !== undefined && at - start >= faults.cutAfter) {
          // Let the bytes already written reach the client, then cut.
          await new Promise((r) => setTimeout(r, 20))
          return void res.destroy()
        }
        const piece = Buffer.from(body.subarray(at, Math.min(end, at + 4096)))
        if (faults.corruptEvery !== undefined) {
          for (let i = 0; i < piece.length; i++) if (++counter % faults.corruptEvery === 0) piece[i] = piece[i]! ^ 1
        }
        await link.send(piece.length)
        if (res.destroyed) return
        stats.bytes += piece.length
        res.write(piece)
      }
      res.end()
    })()
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stats,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

const LIMIT = 256 * 1024 * 1024

async function readAll(mirror: Mirror, object: string, prefix: Array<Uint8Array>, stallMs: number): Promise<void> {
  const from = prefix.reduce((n, p) => n + p.length, 0)
  for await (const part of readStream(mirror, object, from, undefined, stallMs)) prefix.push(part)
}

async function manifestFrom(mirror: Mirror, pin: ReleasePin, stallMs: number) {
  const parts: Array<Uint8Array> = []
  await readAll(mirror, "/stax.json", parts, stallMs)
  const manifest = decodeAppManifest(JSON.parse(Buffer.concat(parts).toString("utf8")))
  return Effect.runPromise(verifyManifest(manifest, pin.appName, pin.manifestIntegrity))
}

/**
 * Today's rules applied to a download: whole files, one source, first mismatch is final.
 * The repository has no loader for `sources[]`, so this is a model and not shipped code.
 */
export async function acquireToday(mirror: Mirror, pin: ReleasePin, skip: ReadonlySet<string>, stallMs = 5000): Promise<AcquiredRelease> {
  const manifest = await manifestFrom(mirror, pin, stallMs)
  const files = new Map<string, Uint8Array>()
  for (const path of Object.keys(manifest.resources)) {
    if (skip.has(path)) continue
    const parts: Array<Uint8Array> = []
    await readAll(mirror, `${path}.br`, parts, stallMs)
    const bytes = brotliDecompressSync(Buffer.concat(parts), { maxOutputLength: LIMIT })
    files.set(path, await Effect.runPromise(verifyResourceBytes(manifest, path, new Uint8Array(bytes))))
  }
  return { manifest, manifestIntegrity: pin.manifestIntegrity, files }
}

/**
 * Best improvement that keeps whole-file SRI: reuse unchanged files, fetch four at a time,
 * resume cut transfers by Range, and change mirror when a finished file fails its digest.
 * With `deltas` it also applies dictionary deltas. The list is handed over at no wire cost.
 */
export async function acquireImproved(
  mirrors: ReadonlyArray<Mirror>, pin: ReleasePin, installed: ReadonlyMap<string, Uint8Array>, skip: ReadonlySet<string>, stallMs = 5000,
  deltas: ReadonlyArray<DeltaEntry> = [],
): Promise<AcquiredRelease> {
  const failures: Array<string> = []
  const attempt = async <A>(work: (mirror: Mirror) => Promise<A>): Promise<A> => {
    for (let i = 0; i < mirrors.length * 6; i++) {
      try {
        return await work(mirrors[i % mirrors.length]!)
      } catch (error) {
        failures.push(String(error))
      }
    }
    throw new Error(`mirrors exhausted: ${failures.slice(-3).join("; ")}`)
  }
  const manifest = await attempt((mirror) => manifestFrom(mirror, pin, stallMs))
  const verify = (path: string, bytes: Uint8Array) => Effect.runPromise(verifyResourceBytes(manifest, path, bytes))
  const files = new Map<string, Uint8Array>()
  const queue = Object.keys(manifest.resources).filter((path) => !skip.has(path))
  const bases = new Map<string, Uint8Array>()
  if (deltas.length > 0) for (const bytes of installed.values()) bases.set(await computeSri(bytes), bytes)
  const worker = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const name = path
      const old = installed.get(name)
      const reused = old && (await verify(name, old).catch(() => undefined))
      if (reused) {
        files.set(name, reused)
        continue
      }
      const n = deltas.findIndex((d) => d.path === name && bases.has(d.base))
      if (n >= 0) {
        const viaDelta = await attempt(async (mirror) => {
          const body: Array<Uint8Array> = []
          await readAll(mirror, deltaObject(n), body, stallMs)
          return verify(name, new Uint8Array(zstdDecompressSync(Buffer.concat(body), { dictionary: bases.get(deltas[n]!.base)!, maxOutputLength: LIMIT })))
        }).catch(() => undefined)
        if (viaDelta) {
          files.set(name, viaDelta)
          continue
        }
      }
      let parts: Array<Uint8Array> = []
      files.set(name, await attempt(async (mirror) => {
        await readAll(mirror, `${name}.br`, parts, stallMs)
        const body = Buffer.concat(parts)
        parts = []
        return verify(name, new Uint8Array(brotliDecompressSync(body, { maxOutputLength: LIMIT })))
      }))
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return { manifest, manifestIntegrity: pin.manifestIntegrity, files }
}

/** Deterministic source-like text: compresses well as a whole and worse in small chunks. */
export function sourceText(lines: number, seed: number): string {
  const n = noise(lines * 4, seed)
  let out = ""
  for (let i = 0; i < lines; i++) {
    const [a, b, c, d] = n.subarray(i * 4, i * 4 + 4) as unknown as [number, number, number, number]
    out += `export const value${a}_${b} = combine(input${c % 32}, "${(a * 65536 + b * 256 + d).toString(36)}", ${d})\n`
  }
  return out
}

/** Deterministic pseudo-random bytes for fixtures. */
export function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  let s = seed >>> 0 || 1
  for (let i = 0; i < length; i++) {
    s ^= s << 13
    s >>>= 0
    s ^= s >>> 17
    s ^= s << 5
    s >>>= 0
    out[i] = s
  }
  return out
}
