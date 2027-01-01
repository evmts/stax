/**
 * Usage: bun experiments/PORT-4155/bench.ts [--wasm-old=FILE --wasm-new=FILE] [--reps=5] [--only=lookup,open,update,tamper,cpu]
 * Prints one JSON line per row. Times are medians with [min, max]. Links are modeled on loopback.
 */
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { gunzipSync, gzipSync } from "node:zlib"
import { Effect } from "effect"
import { decodeAppManifest, type AppManifest } from "@stax/core"
import { canonicalManifestJson, computeSri, verifyManifest } from "@stax/integrity"
import { memoryCache, type ChunkCache } from "./cache.ts"
import { encode, indexPath, packPath, type Boundaries } from "./format.ts"
import { find, hashOf, ledger, RECORD, type ReadAt } from "./ledger.ts"
import { precompress, startMirror, type Behavior, type Link } from "./mirror.ts"
import { VerifiedReader } from "./reader.ts"
import { sealApp, type SealedApp } from "./seal.ts"
import { openImproved, openToday, PART, partPath, splitReader } from "./whole-file.ts"

const argument = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const reps = Number(argument("reps") ?? 5)
const only = argument("only")?.split(",")
const enabled = (name: string) => !only || only.includes(name)
const PATH = "/data.bin"
const MiB = 1 << 20
const links: Record<string, Link> = {
  "10Mbit/80ms": { megabitsPerSecond: 10, roundTripMs: 80 },
  "50Mbit/40ms": { megabitsPerSecond: 50, roundTripMs: 40 },
  "1000Mbit/5ms": { megabitsPerSecond: 1000, roundTripMs: 5 },
}

/** Mirrors also serve the manifest, because every arm has to fetch and verify it first. */
const withManifest = (app: SealedApp): SealedApp => {
  const files = new Map(app.files).set("/stax.json", Buffer.from(app.manifestJson))
  for (const path of ["/stax.json", PATH]) if (files.has(path)) precompress(files.get(path)!)
  return { ...app, files }
}
const seal = async (bytes: Uint8Array, version = "1.0.0", boundaries?: Boundaries) =>
  withManifest(await sealApp({ "/index.html": Buffer.from("<!doctype html>"), [PATH]: bytes }, { appName: "bench", appVersion: version, chunked: [PATH], ...(boundaries ? { boundaries } : {}) }))
const sealSplit = async (bytes: Uint8Array) => {
  const parts: Record<string, Uint8Array> = { "/index.html": Buffer.from("<!doctype html>") }
  for (let at = 0; at < bytes.length; at += PART) parts[partPath(at / PART)] = bytes.subarray(at, at + PART)
  return withManifest(await sealApp(parts, { appName: "bench", appVersion: "1.0.0", chunked: [] }))
}
const fetchManifest = async (app: SealedApp, mirror: string): Promise<AppManifest> => {
  const response = await fetch(`${mirror}/stax.json`, { headers: { "x-want-gzip": "1" } })
  const manifest = decodeAppManifest(JSON.parse(gunzipSync(new Uint8Array(await response.arrayBuffer())).toString()))
  return Effect.runPromise(verifyManifest(manifest, "bench", app.manifestIntegrity))
}
const open = (app: SealedApp, mirrors: string[], cache: ChunkCache = memoryCache()) =>
  VerifiedReader.open({ manifest: app.manifest, appName: "bench", manifestIntegrity: app.manifestIntegrity, mirrors, cache })
const emit = (row: object) => console.log(JSON.stringify(row))
const spread = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const round = (n: number) => Math.round(n * 10) / 10
  return { median: round(sorted[sorted.length >> 1]!), range: [round(sorted[0]!), round(sorted.at(-1)!)] }
}
const slice = (bytes: Uint8Array): ReadAt => async (offset, length) => bytes.subarray(offset, offset + length)

type Arm = "today" | "improved" | "split" | "chunks"
const arms: Arm[] = ["today", "improved", "chunks"]

/** Runs `task` once per repetition against fresh mirrors and caches. The task returns its own milestones. */
async function measure(app: SealedApp, behaviors: Behavior[], task: (urls: string[]) => Promise<Record<string, number>>) {
  const samples: Array<Record<string, number>> = []
  for (let i = 0; i < reps; i++) {
    const mirrors = behaviors.map((behavior) => startMirror(app.files, behavior))
    samples.push(await task(mirrors.map((mirror) => mirror.url)))
    const usage = mirrors.map((mirror) => mirror.take())
    samples.at(-1)!.bytes = usage.reduce((sum, u) => sum + u.bytes, 0)
    samples.at(-1)!.requests = usage.reduce((sum, u) => sum + u.requests, 0)
    mirrors.forEach((mirror) => mirror.stop())
  }
  return Object.fromEntries(Object.keys(samples[0]!).map((key) => [key, spread(samples.map((s) => s[key]!))]))
}

if (enabled("lookup")) {
  const cases: Array<[number, string]> = [[1, "50Mbit/40ms"], [4, "50Mbit/40ms"], [16, "50Mbit/40ms"], [64, "50Mbit/40ms"], [16, "10Mbit/80ms"], [64, "1000Mbit/5ms"]]
  for (const [size, link] of cases) {
    const count = (size * MiB) / RECORD
    const data = ledger(count)
    const [plain, split] = [await seal(data), await sealSplit(data)]
    for (const arm of ["today", "improved", "split", "chunks"] as const) {
      const app = arm === "split" ? split : plain
      const result = await measure(app, [{ link: links[link]! }], async ([url]) => {
        const started = performance.now()
        const manifest = await fetchManifest(app, url!)
        const reader = arm === "chunks" ? await open({ ...app, manifest }, [url!]) : undefined
        const readAt: ReadAt = reader
          ? (offset, length) => reader.read(PATH, offset, length)
          : arm === "split"
            ? splitReader(manifest, [url!])
            : slice(arm === "today" ? await openToday(manifest, url!, PATH) : await openImproved(manifest, [url!], PATH, memoryCache()))
        const total = reader ? await reader.size(PATH) : data.length
        const lookup = async (i: number) => {
          const row = await find(hashOf(i), total, readAt)
          if (row?.block !== 20_000_000 + Math.floor(i / 150)) throw new Error("Wrong answer")
        }
        await lookup(Math.floor(count / 3))
        const firstMs = performance.now() - started
        for (let k = 1; k <= 20; k++) await lookup((k * 7919) % count)
        return { firstMs, after21Ms: performance.now() - started }
      })
      emit({ scenario: "first verified lookup", size: `${size}MiB`, link, arm, ...result })
    }
  }
}

const oldWasm = argument("wasm-old")
const newWasm = argument("wasm-new")

if (enabled("open")) {
  const cases: Array<[string, Uint8Array]> = [["ledger 16MiB", ledger((16 * MiB) / RECORD)]]
  if (newWasm) cases.push(["real wasm", readFileSync(newWasm)])
  for (const [name, bytes] of cases) {
    const app = await seal(bytes)
    for (const arm of arms) {
      const result = await measure(app, [{ link: links["50Mbit/40ms"]! }], async ([url]) => {
        const started = performance.now()
        const manifest = await fetchManifest(app, url!)
        let firstByteMs = 0
        const source =
          arm === "chunks"
            ? (await open({ ...app, manifest }, [url!])).stream(PATH)
            : [arm === "today" ? await openToday(manifest, url!, PATH) : await openImproved(manifest, [url!], PATH, memoryCache())]
        const parts: Uint8Array[] = []
        for await (const part of source) {
          firstByteMs ||= performance.now() - started
          parts.push(part)
        }
        const all = Buffer.concat(parts)
        if (!all.equals(bytes)) throw new Error("Wrong bytes")
        if (name === "real wasm") await WebAssembly.compile(all)
        return { firstByteMs, completeMs: performance.now() - started }
      })
      emit({ scenario: "open whole resource", resource: name, size: bytes.length, arm, ...result })
    }
  }
}

if (enabled("update")) {
  const count = (16 * MiB) / RECORD
  const grown = Math.floor(count * 1.01)
  const cases: Array<[string, Uint8Array, Uint8Array]> = [
    ["ledger in block order, 1% appended", ledger(count, "block"), ledger(grown, "block")],
    ["ledger in hash order, 1% scattered", ledger(count), ledger(grown)],
  ]
  if (oldWasm && newWasm) cases.push(["real wasm release", readFileSync(oldWasm), readFileSync(newWasm)])
  for (const [name, before, after] of cases) {
    for (const [arm, boundaries] of [["improved", undefined], ["fixed 64KiB chunks", { kind: "fixed", size: 65536 }], ["chunks", undefined]] as const) {
      const [first, second] = [await seal(before, "1.0.0", boundaries), await seal(after, "1.1.0", boundaries)]
      const cache = memoryCache()
      const [a, b] = [startMirror(first.files), startMirror(second.files)]
      let result: Uint8Array
      if (arm === "improved") {
        await openImproved(first.manifest, [a.url], PATH, cache)
        result = await openImproved(second.manifest, [b.url], PATH, cache)
      } else {
        for await (const _ of (await open(first, [a.url], cache)).stream(PATH));
        const parts: Uint8Array[] = []
        for await (const part of (await open(second, [b.url], cache)).stream(PATH)) parts.push(part)
        result = Buffer.concat(parts)
      }
      if (!Buffer.from(result).equals(after)) throw new Error("Wrong bytes")
      const usage = b.take()
      emit({ scenario: "update", change: name, arm, rawBytes: after.length, ...usage, share: Math.round((usage.bytes / after.length) * 1000) / 1000 })
      a.stop()
      b.stop()
    }
  }
}

if (enabled("tamper")) {
  const app = await seal(ledger((16 * MiB) / RECORD))
  const link = links["50Mbit/40ms"]!
  const last = { link, tamper: { path: "", offset: 0 } }
  for (const arm of arms) {
    const target = arm === "chunks" ? packPath(PATH) : PATH
    const behaviors: Behavior[] = [{ ...last, tamper: { path: target, offset: app.files.get(target)!.length - 1 } }, { link }]
    const result = await measure(app, behaviors, async (urls) => {
      const started = performance.now()
      let opened = 1
      try {
        if (arm === "today") await openToday(app.manifest, urls[0]!, PATH)
        else if (arm === "improved") await openImproved(app.manifest, urls, PATH, memoryCache())
        else for await (const _ of (await open(app, urls)).stream(PATH));
      } catch {
        opened = 0
      }
      return { opened, ms: performance.now() - started }
    })
    emit({ scenario: "first mirror flips the last bit", size: "16MiB", arm, ...result })
  }
}

if (enabled("cpu")) {
  const bytes = ledger((16 * MiB) / RECORD)
  const time = async (work: () => unknown) => {
    const samples: number[] = []
    for (let i = 0; i < reps; i++) {
      const started = performance.now()
      await work()
      samples.push(performance.now() - started)
    }
    return spread(samples)
  }
  emit({ scenario: "cpu", work: "seal chunks 16MiB", ms: await time(() => encode(bytes)) })
  const app = await seal(bytes)
  const extra = app.files.get(indexPath(PATH))!.length + app.files.get(packPath(PATH))!.length
  emit({ scenario: "cost", work: "extra mirror storage", share: extra / bytes.length, indexBytes: app.files.get(indexPath(PATH))!.length })
  const mirror = startMirror(app.files)
  emit({ scenario: "cpu", work: "today, unthrottled 16MiB", ms: await time(() => openToday(app.manifest, mirror.url, PATH)) })
  emit({ scenario: "cpu", work: "chunks, unthrottled 16MiB", ms: await time(async () => { for await (const _ of (await open(app, [mirror.url])).stream(PATH)); }) })
  mirror.stop()
  // The same idea without new code would list every 64 KiB part as its own manifest resource.
  const split = await sealSplit(bytes)
  const check = (sealed: SealedApp) => Effect.runPromise(verifyManifest(sealed.manifest, "bench", sealed.manifestIntegrity))
  emit({ scenario: "cost", work: "manifest bytes for 16MiB", chunks: app.manifestJson.length, splitFiles: split.manifestJson.length })
  for (const entries of [1024, 16_384]) {
    const resources: Record<string, string> = { "/index.html": split.entrypointIntegrity }
    for (let i = 0; i < entries; i++) resources[partPath(i)] = `sha384-${createHash("sha384").update(`${i}`).digest("base64")}`
    const manifest = { ...split.manifest, resources }
    const manifestJson = canonicalManifestJson(manifest)
    const large = { ...split, manifest, manifestJson, manifestIntegrity: await computeSri(manifestJson) }
    const row = { parts: entries, dataset: `${entries / 16}MiB`, manifestBytes: manifestJson.length, gzipBytes: gzipSync(manifestJson).length }
    emit({ scenario: "scale", work: "verifyManifest", ...row, chunkIndexBytesAtSameCount: 16 + entries * 40, ms: await time(() => check(large)) })
  }
  emit({ scenario: "cpu", work: "verifyManifest, split files", ms: await time(() => check(split)) })
  emit({ scenario: "cpu", work: "verifyManifest, chunks", ms: await time(() => check(app)) })
}
