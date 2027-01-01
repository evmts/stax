import { afterEach, describe, expect, it } from "bun:test"
import { Effect, Exit } from "effect"
import { computeSri, canonicalManifestJson, verifyManifest, verifyResourceBytes } from "@stax/integrity"
import { acquireRelease, type AcquireOptions } from "./acquire.ts"
import { DEFAULT_PARAMS, INDEX_PATH, chunkDigest, decodeIndex, splitChunks } from "./format.ts"
import { httpMirror } from "./http-mirror.ts"
import { brotli, publishRelease, type PublishedRelease } from "./seal.ts"
import { Link, noise, serveMirror, sourceText, type Faults, type TestMirror } from "./testkit.ts"

const enc = new TextEncoder()
const fast = () => new Link(1e9, 0)
const open: Array<TestMirror> = []
afterEach(() => open.splice(0).forEach((m) => m.close()))

const release = (code: Uint8Array, version = "1.0.0", previous: ReadonlyArray<ReadonlyMap<string, Uint8Array>> = []) =>
  publishRelease(
    new Map([
      ["/index.html", enc.encode("<!doctype html><title>relay</title>")],
      ["/assets/app.js", code],
      ["/assets/empty.txt", new Uint8Array(0)],
    ]),
    { appName: "relay-app", appVersion: version, capabilities: ["node:read"] },
    DEFAULT_PARAMS,
    previous,
  )
const serve = async (objects: ReadonlyMap<string, Uint8Array>, faults?: Faults) => {
  const mirror = await serveMirror(objects, fast(), faults)
  open.push(mirror)
  return mirror
}
const optionsFor = (r: PublishedRelease, mirrors: ReadonlyArray<TestMirror>): AcquireOptions => ({
  mirrors: mirrors.map((m) => httpMirror(m.url)),
  pin: { appName: "relay-app", manifestIntegrity: r.sealed.manifestIntegrity },
  stallMs: 300,
})
const run = (options: AcquireOptions) => Effect.runPromise(acquireRelease(options))
const failure = async (options: AcquireOptions): Promise<string> => {
  const exit = await Effect.runPromiseExit(acquireRelease(options))
  expect(Exit.isFailure(exit)).toBe(true)
  return Exit.isFailure(exit) ? JSON.stringify(exit.cause) : ""
}
const code = noise(600_000, 7)

describe("chunker", () => {
  it("covers the input exactly, respects bounds, and re-aligns after an insertion", () => {
    const chunks = splitChunks(code, DEFAULT_PARAMS)
    expect(Buffer.concat(chunks).equals(Buffer.from(code))).toBe(true)
    for (const c of chunks.slice(0, -1)) {
      expect(c.length).toBeGreaterThanOrEqual(DEFAULT_PARAMS.min)
      expect(c.length).toBeLessThanOrEqual(DEFAULT_PARAMS.max)
    }
    const edited = Buffer.concat([code.subarray(0, 300_000), enc.encode("inserted"), code.subarray(300_000)])
    const known = new Set(chunks.map(chunkDigest))
    const changed = splitChunks(edited, DEFAULT_PARAMS).filter((c) => !known.has(chunkDigest(c)))
    expect(changed.length).toBeLessThanOrEqual(3)
    expect(splitChunks(new Uint8Array(0), DEFAULT_PARAMS)).toEqual([])
  })
})

describe("compatibility with @stax/integrity", () => {
  it("publishes a manifest and files that the unmodified verifier accepts", async () => {
    const r = await release(code)
    const manifest = await Effect.runPromise(verifyManifest(r.sealed.manifest, "relay-app", r.sealed.manifestIntegrity))
    for (const [path, bytes] of r.files) await Effect.runPromise(verifyResourceBytes(manifest, path, bytes))
    expect(Object.keys(manifest.resources)).toContain(INDEX_PATH)
  })
})

describe("acquire", () => {
  it("installs exact bytes, and an update downloads only what changed", async () => {
    const v1 = await release(code)
    const m1 = await serve(v1.objects)
    const got = await run(optionsFor(v1, [m1]))
    expect([...got.files.keys()].sort()).toEqual([...v1.files.keys()].sort())
    for (const [path, bytes] of v1.files) expect(Buffer.from(bytes).equals(Buffer.from(got.files.get(path)!))).toBe(true)

    const edited = new Uint8Array(Buffer.concat([code.subarray(0, 9_000), enc.encode("x"), code.subarray(9_000)]))
    const v2 = await release(edited, "1.0.1")
    const m2 = await serve(v2.objects)
    const next = await run({ ...optionsFor(v2, [m2]), installed: got.files })
    expect(Buffer.from(next.files.get("/assets/app.js")!).equals(Buffer.from(edited))).toBe(true)
    expect(m2.stats.bytes).toBeLessThan(m1.stats.bytes / 5)
  })

  it("does not trust installed or cached bytes", async () => {
    const r = await release(code)
    const damaged = new Uint8Array(code)
    damaged[123_456] = damaged[123_456]! ^ 1
    const partial = new Map(splitChunks(code, DEFAULT_PARAMS).map((c) => [chunkDigest(c), noise(c.length, 3)] as const))
    const got = await run({ ...optionsFor(r, [await serve(r.objects)]), installed: new Map([["/assets/app.js", damaged]]), partial })
    expect(Buffer.from(got.files.get("/assets/app.js")!).equals(Buffer.from(code))).toBe(true)
  })

  it("finishes across corrupt, cut, stalled, and missing mirrors when one honest mirror exists", async () => {
    const r = await release(code)
    const mirrors = [
      await serve(r.objects, { corruptEvery: 5_000 }),
      await serve(r.objects, { cutAfter: 20_000 }),
      await serve(r.objects, { stall: true }),
      await serve(new Map()),
      await serve(r.objects),
    ]
    const got = await run(optionsFor(r, mirrors))
    expect(Buffer.from(got.files.get("/assets/app.js")!).equals(Buffer.from(code))).toBe(true)
  }, 20_000)

  it("resumes an interrupted acquire from verified chunks", async () => {
    const r = await release(code)
    const partial = new Map<string, Uint8Array>()
    const cut = new Map(r.objects)
    cut.set("/stax.pack", r.objects.get("/stax.pack")!.subarray(0, 300_000))
    await failure({ ...optionsFor(r, [await serve(cut)]), partial })
    expect(partial.size).toBeGreaterThan(5)
    const mirror = await serve(r.objects)
    await run({ ...optionsFor(r, [mirror]), partial })
    expect(mirror.stats.bytes).toBeLessThan(400_000)
  })

  it("hard-fails when every mirror serves wrong bytes", async () => {
    const r = await release(code)
    const evil = await release(noise(600_000, 8))
    const swapped = new Map(r.objects)
    swapped.set("/stax.pack", evil.objects.get("/stax.pack")!)
    expect(await failure(optionsFor(r, [await serve(swapped), await serve(swapped)]))).toContain("MirrorsExhaustedError")
    // A different, internally consistent release under the same pin.
    expect(await failure(optionsFor(r, [await serve(evil.objects)]))).toContain("MirrorsExhaustedError")
    // A changed index is refused by its SRI in the manifest.
    const badIndex = new Map(r.objects)
    badIndex.set(`${INDEX_PATH}.br`, evil.objects.get(`${INDEX_PATH}.br`)!)
    expect(await failure(optionsFor(r, [await serve(badIndex)]))).toContain("MirrorsExhaustedError")
  }, 20_000)

  it("refuses an index that disagrees with the whole-file SRI, even when it is pinned", async () => {
    const r = await release(code)
    const other = await release(noise(600_000, 9))
    // The publisher pinned the index of a different build. Chunks verify, the file must not.
    const manifest = { ...r.sealed.manifest, resources: { ...r.sealed.manifest.resources, [INDEX_PATH]: await computeSri(other.files.get(INDEX_PATH)!) } }
    const objects = new Map(other.objects)
    objects.set("/stax.json", enc.encode(canonicalManifestJson(manifest)))
    const pin = { appName: "relay-app", manifestIntegrity: await computeSri(canonicalManifestJson(manifest)) }
    expect(await failure({ ...optionsFor(r, [await serve(objects)]), pin })).toContain("IntegrityMismatchError")
  })

  it("bounds decompression of a hostile chunk by the pinned raw length", async () => {
    const r = await release(new Uint8Array(5_000).fill(65))
    const objects = new Map(r.objects)
    objects.set("/stax.pack", brotli(new Uint8Array(8 << 20)))
    expect(await failure(optionsFor(r, [await serve(objects)]))).toContain("MirrorsExhaustedError")
  }, 20_000)
})

describe("planner paths on compressible files", () => {
  const text = sourceText(12_000, 5)
  const v1Code = enc.encode(text)
  const v2Code = enc.encode(text.slice(0, 200_000).replaceAll("value17_", "renamed17_") + text.slice(200_000))
  const app = "/assets/app.js"
  const same = (a: Uint8Array | undefined, b: Uint8Array) => expect(a !== undefined && Buffer.from(a).equals(Buffer.from(b))).toBe(true)
  const size = (r: PublishedRelease, name: string) => r.objects.get(name)!.length
  const overhead = (r: PublishedRelease) => size(r, "/stax.json") + size(r, `${INDEX_PATH}.br`) + 2_048

  it("installs through the whole stream, which is smaller than the pack", async () => {
    const r = await release(v1Code)
    expect(size(r, `${app}.br`)).toBeLessThan(size(r, "/stax.pack"))
    const mirror = await serve(r.objects)
    same((await run(optionsFor(r, [mirror]))).files.get(app), v1Code)
    expect(mirror.stats.bytes).toBeLessThan(size(r, `${app}.br`) + overhead(r))
  })

  it("updates through a pinned delta, and falls back when the delta or its base is bad", async () => {
    const v1 = await release(v1Code)
    const v2 = await release(v2Code, "1.0.1", [v1.files])
    expect(v2.objects.has("/stax.deltas/0")).toBe(true)
    const good = await serve(v2.objects)
    same((await run({ ...optionsFor(v2, [good]), installed: v1.files })).files.get(app), v2Code)
    expect(good.stats.bytes).toBeLessThan(size(v2, "/stax.deltas/0") + overhead(v2))

    const flipped = new Uint8Array(v2.objects.get("/stax.deltas/0")!)
    flipped[flipped.length >> 1] = flipped[flipped.length >> 1]! ^ 1
    for (const body of [flipped, noise(flipped.length, 4), flipped.subarray(0, 100), undefined]) {
      const objects = new Map(v2.objects)
      if (body) objects.set("/stax.deltas/0", body)
      else objects.delete("/stax.deltas/0")
      same((await run({ ...optionsFor(v2, [await serve(objects)]), installed: v1.files })).files.get(app), v2Code)
    }
    const damaged = new Uint8Array(v1Code)
    damaged[50_000] = damaged[50_000]! ^ 1
    const mirror = await serve(v2.objects)
    same((await run({ ...optionsFor(v2, [mirror]), installed: new Map([[app, damaged]]) })).files.get(app), v2Code)
    // The damaged base does not match any delta. Its intact chunks still count.
    expect(mirror.stats.bytes).toBeLessThan(size(v2, `${app}.br`))
  }, 20_000)

  it("keeps the good prefix of a corrupt or cut whole stream", async () => {
    const r = await release(v1Code)
    const br = r.objects.get(`${app}.br`)!
    const flipped = new Uint8Array(br)
    flipped[Math.floor(br.length * 0.8)] = flipped[Math.floor(br.length * 0.8)]! ^ 1
    const objects = new Map(r.objects)
    objects.set(`${app}.br`, flipped)
    const corrupt = await serve(objects)
    same((await run(optionsFor(r, [corrupt]))).files.get(app), v1Code)
    // Fetching the file twice would cost at least two whole streams.
    expect(corrupt.stats.bytes).toBeLessThan(br.length * 1.8)
    const cut = await serve(r.objects, { cutAfter: 40_000 })
    same((await run(optionsFor(r, [cut]))).files.get(app), v1Code)
    expect(cut.stats.bytes).toBeLessThan(br.length * 1.2 + overhead(r))
  }, 20_000)

  it("assembles a release when every mirror is permanently damaged in a different place", async () => {
    const r = await release(v1Code)
    const damage = (at: number) =>
      new Map([...r.objects].map(([name, body]) => {
        const copy = new Uint8Array(body)
        const i = Math.floor(copy.length * at)
        if (name === `${app}.br` || name === "/stax.pack") copy[i] = copy[i]! ^ 1
        return [name, copy] as const
      }))
    const got = await run(optionsFor(r, [await serve(damage(0.3)), await serve(damage(0.6))]))
    same(got.files.get(app), v1Code)
  }, 20_000)

  it("hard-fails when every representation of the release is wrong", async () => {
    const v1 = await release(v1Code)
    const v2 = await release(v2Code, "1.0.1", [v1.files])
    const objects = new Map(v2.objects)
    for (const name of [`${app}.br`, "/stax.pack", "/stax.deltas/0"]) objects.set(name, v1.objects.get(name) ?? noise(9_000, 2))
    expect(await failure({ ...optionsFor(v2, [await serve(objects)]), installed: v1.files })).toContain("MirrorsExhaustedError")
  }, 20_000)
})

describe("index decoder", () => {
  it("rejects malformed indexes", async () => {
    const good = JSON.parse(new TextDecoder().decode((await release(code)).files.get(INDEX_PATH)!))
    const bad = [
      null, {}, { ...good, v: 2 }, { ...good, params: { min: 0, bits: 13, max: 10 } },
      { ...good, chunks: [[1, 1, "short"]] }, { ...good, chunks: [[1e9, 1, chunkDigest(code)]] },
      { ...good, whole: {} }, { ...good, deltas: [{ path: "/nope", base: `sha384-${"A".repeat(64)}`, size: 1 }] },
      { ...good, resources: { "/a": [good.chunks.length] } }, { ...good, resources: { "/a": [-1] } },
    ]
    for (const b of bad) expect(() => decodeIndex(enc.encode(JSON.stringify(b)))).toThrow()
    expect(decodeIndex(enc.encode(JSON.stringify(good))).chunks.length).toBeGreaterThan(10)
  })
})
