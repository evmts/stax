import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sealManifest } from "@stax/integrity"
import { directoryCache, memoryCache, type ChunkCache } from "./cache.ts"
import { cut, decodeFrame, decodeIndex, encode, indexPath, packPath } from "./format.ts"
import { find, hashOf, ledger } from "./ledger.ts"
import { startMirror, type Behavior } from "./mirror.ts"
import { VerifiedReader } from "./reader.ts"
import { sealApp, type SealedApp } from "./seal.ts"
import { openImproved, openToday, PART, partPath, splitReader } from "./whole-file.ts"

const PATH = "/ledger.bin"
const COUNT = 20_000
const data = ledger(COUNT)
const app = await sealApp({ "/index.html": Buffer.from("<!doctype html>"), [PATH]: data }, { appName: "explorer", appVersion: "1.0.0", chunked: [PATH] })
const index = decodeIndex(app.files.get(indexPath(PATH))!)

const running: Array<{ stop(): unknown }> = []
afterEach(() => running.splice(0).forEach((mirror) => mirror.stop()))
const mirror = (behavior: Behavior = {}, files = app.files) => {
  const started = startMirror(files, behavior)
  running.push(started)
  return started
}
const open = (mirrors: string[], cache: ChunkCache = memoryCache(), sealed: SealedApp = app) =>
  VerifiedReader.open({ manifest: sealed.manifest, appName: "explorer", manifestIntegrity: sealed.manifestIntegrity, mirrors, cache, stallMs: 300 })
const collect = async (chunks: AsyncIterable<Uint8Array>) => {
  const parts: Uint8Array[] = []
  for await (const part of chunks) parts.push(part)
  return Buffer.concat(parts)
}
const failure = async (work: Promise<unknown>) => work.then(() => "resolved", (error) => error._tag ?? error.name)

describe("format", () => {
  it("round-trips empty, tiny, repetitive and random input under both chunkers", () => {
    for (const input of [Buffer.alloc(0), Buffer.from("a"), Buffer.alloc(700_000), data.subarray(0, 700_001)]) {
      for (const boundaries of [{ kind: "content", bits: 13 }, { kind: "content", bits: 16 }, { kind: "fixed", size: 65536 }] as const) {
        const { index: encoded, pack } = encode(input, boundaries)
        const decoded = decodeIndex(encoded)
        const parts = decoded.chunks.map((ref) => decodeFrame(ref, pack.subarray(ref.packStart, ref.packStart + ref.packLength)))
        expect(Buffer.concat(parts).equals(input)).toBe(true)
      }
    }
  })

  it("keeps cut points after an insertion, where fixed chunks lose all of them", () => {
    const edited = Buffer.concat([data.subarray(0, 1000), Buffer.from("inserted"), data.subarray(1000)])
    const kept = (boundaries: Parameters<typeof cut>[1]) => {
      const before = new Set(cut(data, boundaries).map((end) => end + 8))
      const after = cut(edited, boundaries).slice(0, -1)
      return after.filter((end) => before.has(end)).length / after.length
    }
    expect(kept({ kind: "content", bits: 13 })).toBeGreaterThan(0.9)
    expect(kept({ kind: "fixed", size: 8192 })).toBe(0)
  })

  it("refuses malformed index bytes", () => {
    const good = Buffer.from(app.files.get(indexPath(PATH))!)
    const mutate = (change: (copy: Buffer) => void) => {
      const copy = Buffer.from(good)
      change(copy)
      return () => decodeIndex(copy)
    }
    expect(() => decodeIndex(good.subarray(0, 10))).toThrow()
    expect(() => decodeIndex(good.subarray(0, -1))).toThrow()
    expect(mutate((copy) => copy.writeUInt32BE(0, 0))).toThrow()
    expect(mutate((copy) => copy.writeUInt32BE(2 ** 31, 4))).toThrow()
    expect(mutate((copy) => copy.writeUInt32BE(2 ** 31, 16 + 32))).toThrow()
    expect(mutate((copy) => copy.writeUInt32BE(0, 16 + 36))).toThrow()
    expect(mutate((copy) => copy.writeBigUInt64BE(1n, 8))).toThrow()
  })
})

describe("reading a sealed app from untrusted mirrors", () => {
  it("streams bytes identical to whole-file verification", async () => {
    const { url } = mirror()
    const reader = await open([url])
    expect((await collect(reader.stream(PATH))).equals(await openToday(app.manifest, url, PATH))).toBe(true)
    expect(reader.faults).toEqual([])
  })

  it("matches a plain slice for 200 random ranges and refuses ranges outside the resource", async () => {
    const reader = await open([mirror().url])
    let seed = 7
    const next = (bound: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % bound
    for (let i = 0; i < 200; i++) {
      const offset = next(data.length)
      const length = Math.min(next(200_000), data.length - offset)
      expect(data.subarray(offset, offset + length).equals(await reader.read(PATH, offset, length))).toBe(true)
    }
    expect(await failure(reader.read(PATH, data.length - 1, 2))).toBe("RangeError")
    expect(await failure(reader.read(PATH, -1, 2))).toBe("RangeError")
  })

  it("finds present transactions, and reports absent ones, from a fraction of the file", async () => {
    const source = mirror()
    const reader = await open([source.url])
    const size = await reader.size(PATH)
    for (const i of [0, 1, 9_999, COUNT - 1]) {
      expect(await find(hashOf(i), size, (at, length) => reader.read(PATH, at, length))).toEqual({
        hash: hashOf(i),
        block: 20_000_000 + Math.floor(i / 150),
        wei: BigInt(i) * 1_000_000_007n,
      })
    }
    expect(await find(hashOf(COUNT), size, (at, length) => reader.read(PATH, at, length))).toBeUndefined()
    expect(source.take().bytes).toBeLessThan(data.length / 4)
  })

  it("never releases a tampered byte, for a flipped bit in any of 40 chunks", async () => {
    for (let i = 0; i < 40; i++) {
      const target = Math.floor((i * index.chunks.length) / 40)
      const ref = index.chunks[target]!
      const { url } = mirror({ tamper: { path: packPath(PATH), offset: ref.packStart + (i % ref.packLength) } })
      const cache = memoryCache()
      const reader = await open([url], cache)
      let released = 0
      const outcome = await failure((async () => {
        for await (const part of reader.stream(PATH)) {
          expect(data.subarray(released, released + part.length).equals(part)).toBe(true)
          released += part.length
        }
      })())
      expect(outcome).toBe("IntegrityMismatchError")
      expect(released).toBe(ref.rawStart)
      expect(cache.entries.has(ref.digest)).toBe(false)
    }
  })

  it("resumes on the next mirror after tampering, truncation, silence and missing files", async () => {
    const middle = index.chunks[index.chunks.length >> 1]!
    const good = mirror()
    const bad: Array<[Behavior, string]> = [
      [{ tamper: { path: packPath(PATH), offset: middle.packStart } }, "digest mismatch"],
      [{ truncateAt: 600_000 }, "Mirror closed the response early"],
      [{ stallAt: 600_000 }, "Mirror stalled"],
    ]
    for (const [behavior, reason] of bad) {
      good.take()
      const reader = await open([mirror(behavior).url, good.url])
      expect((await collect(reader.stream(PATH))).equals(data)).toBe(true)
      expect(reader.faults.map((fault) => fault.reason)).toEqual([reason])
      expect(good.take().bytes).toBeLessThan(index.packLength * 0.75)
    }
    const reader = await open([mirror({}, new Map()).url, good.url])
    expect((await collect(reader.stream(PATH))).equals(data)).toBe(true)
  })

  it("accepts a mirror that ignores ranges", async () => {
    const reader = await open([mirror({ ignoreRange: true }).url])
    expect(Buffer.from(await reader.read(PATH, 900_000, 5000)).equals(data.subarray(900_000, 905_000))).toBe(true)
  })

  it("fails closed when the index is tampered, the manifest is altered or the path is unlisted", async () => {
    const { url } = mirror({ tamper: { path: indexPath(PATH), offset: 20 } })
    expect(await failure((await open([url])).read(PATH, 0, 1))).toBe("IntegrityMismatchError")
    expect(await failure((await open([mirror().url])).read("/index.html", 0, 1))).toBe("UnlistedResourceError")
    const altered = { ...app, manifest: { ...app.manifest, appVersion: "1.0.1" } }
    expect(await failure(open([url], memoryCache(), altered))).toBe("SelfClaimMismatchError")
  })

  it("reports a publisher whose chunks and resource disagree", async () => {
    const files = new Map(app.files)
    files.set(PATH, Buffer.from("something else"))
    const sealed = { ...(await sealManifest(files, { appName: "explorer", appVersion: "1.0.0", capabilities: [] })), files }
    const reader = await open([mirror({}, files).url], memoryCache(), sealed)
    expect(await failure(collect(reader.stream(PATH)))).toBe("IntegrityMismatchError")
  })

  it("keeps verified chunks across restarts and repairs a corrupted cache", async () => {
    const root = mkdtempSync(join(tmpdir(), "stax-chunks-"))
    const source = mirror()
    await collect((await open([source.url], directoryCache(root))).stream(PATH))
    source.take()
    expect((await collect((await open([source.url], directoryCache(root))).stream(PATH))).equals(data)).toBe(true)
    expect(source.take()).toEqual({ bytes: 0, requests: 0 })
    writeFileSync(join(root, index.chunks[3]!.digest), "corrupted")
    expect((await collect((await open([source.url], directoryCache(root))).stream(PATH))).equals(data)).toBe(true)
    expect(source.take()).toEqual({ bytes: index.chunks[3]!.packLength, requests: 1 })
    expect(readdirSync(root).some((name) => name.startsWith("."))).toBe(false)
  })
})

describe("comparison arms", () => {
  it("split parts return the same ranges and refuse a flipped bit", async () => {
    const parts: Record<string, Uint8Array> = { "/index.html": Buffer.from("x") }
    for (let at = 0; at < data.length; at += PART) parts[partPath(at / PART)] = data.subarray(at, at + PART)
    const split = await sealApp(parts, { appName: "explorer", appVersion: "1.0.0", chunked: [] })
    const read = splitReader(split.manifest, [mirror({}, split.files).url])
    for (const [offset, length] of [[0, 1], [65_500, 200], [100, 200_000]] as const) {
      expect(Buffer.from(await read(offset, length)).equals(data.subarray(offset, offset + length))).toBe(true)
    }
    const bad = splitReader(split.manifest, [mirror({ tamper: { path: partPath(1), offset: 9 } }, split.files).url])
    expect(await failure(bad(65_500, 200))).toBe("IntegrityMismatchError")
    const hostile = mirror({ tamper: { path: partPath(1), offset: 9 } }, split.files)
    const recovered = splitReader(split.manifest, [hostile.url, mirror({}, split.files).url])
    expect(Buffer.from(await recovered(65_500, 200_000)).equals(data.subarray(65_500, 265_500))).toBe(true)
    expect(hostile.take().requests).toBe(2)
  })

  it("whole-file arms accept the original and refuse one flipped bit", async () => {
    const good = mirror().url
    const bad = mirror({ tamper: { path: PATH, offset: 5 } }).url
    expect((await openImproved(app.manifest, [good], PATH, memoryCache())).length).toBe(data.length)
    expect(await failure(openToday(app.manifest, bad, PATH))).toBe("IntegrityMismatchError")
    expect(await failure(openImproved(app.manifest, [bad], PATH, memoryCache()))).toBe("IntegrityMismatchError")
    expect((await openImproved(app.manifest, [bad, good], PATH, memoryCache())).length).toBe(data.length)
  })
})
