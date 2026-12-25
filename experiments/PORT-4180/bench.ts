/**
 * bun bench.ts [--runs=3] [--sweep] name=installedDist,newDist[,deltaBaseDist] [...]
 * Each dist is a sealed Vite output directory. Deltas are published against `deltaBaseDist`
 * (default: the installed one). Name another one to model a skipped version. Compares four ways to acquire the same bytes
 * over one shaped loopback link. Every result is checked byte for byte against the dist.
 */
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { acquireRelease } from "./acquire.ts"
import { DEFAULT_PARAMS, INDEX_PATH, decodeIndex } from "./format.ts"
import { httpMirror } from "./http-mirror.ts"
import { publishRelease, type PublishedRelease } from "./seal.ts"
import { Link, acquireImproved, acquireToday, serveMirror, type Faults } from "./testkit.ts"

const args = process.argv.slice(2)
const runs = Number(args.find((a) => a.startsWith("--runs="))?.slice(7) ?? 3)
const pairs = args.filter((a) => !a.startsWith("--"))
const kb = (n: number) => `${(n / 1024).toFixed(1)}`

async function loadDist(dir: string): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    const path = `/${file.slice(dir.replace(/\/$/, "").length + 1)}`
    if (path !== "/stax.json") out.set(path, new Uint8Array(await readFile(file)))
  }
  return out
}
const publish = (dist: ReadonlyMap<string, Uint8Array>, version: string, bits = DEFAULT_PARAMS.bits, previous: ReadonlyArray<ReadonlyMap<string, Uint8Array>> = []) =>
  publishRelease(dist, { appName: "bench-app", appVersion: version, capabilities: ["node:read"] }, {
    min: 2 ** (bits - 2), bits, max: 2 ** (bits + 3),
  }, previous)

const LINKS = [
  { name: "100Mbps/20ms", rate: 12_500_000, rtt: 20 },
  { name: "10Mbps/80ms", rate: 1_250_000, rtt: 80 },
  { name: "1.6Mbps/150ms", rate: 200_000, rtt: 150 },
]
const NONE: ReadonlyMap<string, Uint8Array> = new Map()
const skip = new Set([INDEX_PATH])
const median = (xs: ReadonlyArray<number>) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

async function scenario(
  label: string, link: (typeof LINKS)[number], release: PublishedRelease,
  installed: ReadonlyMap<string, Uint8Array>, faults: ReadonlyArray<Faults>,
): Promise<void> {
  const { deltas } = decodeIndex(release.files.get(INDEX_PATH)!)
  const pin = { appName: "bench-app", manifestIntegrity: release.sealed.manifestIntegrity }
  for (const method of ["today", "improved", "improved+delta", "relay"] as const) {
    const ms: Array<number> = []
    const bytes: Array<number> = []
    let failed = 0
    for (let i = 0; i < runs; i++) {
      const shared = new Link(link.rate, link.rtt)
      const servers = await Promise.all(faults.map((f) => serveMirror(release.objects, shared, f)))
      const mirrors = servers.map((s) => httpMirror(s.url))
      const begin = performance.now()
      try {
        const got =
          method === "today" ? await acquireToday(mirrors[0]!, pin, skip)
          : method !== "relay" ? await acquireImproved(mirrors, pin, installed, skip, 5000, method === "improved" ? [] : deltas)
          : await Effect.runPromise(acquireRelease({ mirrors, pin, installed }))
        ms.push(performance.now() - begin)
        for (const [path, want] of release.files) {
          if (method !== "relay" && path === INDEX_PATH) continue
          if (!Buffer.from(want).equals(Buffer.from(got.files.get(path) ?? []))) throw new Error(`WRONG BYTES ${path}`)
        }
      } catch (error) {
        if (String(error).includes("WRONG BYTES")) throw error
        failed++
      }
      bytes.push(servers.reduce((n, s) => n + s.stats.bytes, 0))
      servers.forEach((s) => s.close())
    }
    const time = ms.length === 0 ? "-" : `${median(ms).toFixed(0)} (${Math.min(...ms).toFixed(0)}-${Math.max(...ms).toFixed(0)})`
    console.log(`| ${label} | ${link.name} | ${method} | ${runs - failed}/${runs} | ${time} | ${kb(median(bytes))} |`)
  }
}

for (const pair of pairs) {
  const [name, dirs] = pair.split("=") as [string, string]
  const [oldDir, newDir, baseDir] = dirs.split(",") as [string, string, string?]
  const [oldDist, newDist] = [await loadDist(oldDir), await loadDist(newDir)]
  if (args.includes("--sweep")) {
    for (const bits of [11, 12, 13, 14, 15, 16]) {
      const [a, b] = [await publish(oldDist, "1.0.0", bits), await publish(newDist, "1.0.1", bits)]
      const index = (r: PublishedRelease) => JSON.parse(new TextDecoder().decode(r.files.get(INDEX_PATH)!)) as { chunks: Array<[number, number, string]> }
      const known = new Set(index(a).chunks.map((c) => c[2]))
      const delta = index(b).chunks.filter((c) => !known.has(c[2])).reduce((n, c) => n + c[1], 0)
      const files = [...b.objects].filter(([k]) => k.endsWith(".br") && !k.startsWith(INDEX_PATH)).reduce((n, [, v]) => n + v.length, 0)
      const ix = b.objects.get(`${INDEX_PATH}.br`)!.length
      console.log(`${name} avg=${2 ** bits} chunks=${index(b).chunks.length} whole.br=${kb(files)}K pack=${kb(b.objects.get("/stax.pack")!.length)}K index=${kb(ix)}K update=${kb(delta + ix)}K`)
    }
    continue
  }
  const v1 = await publish(oldDist, "1.0.0")
  const v2 = await publish(newDist, "1.0.1", undefined, [baseDir === undefined ? oldDist : await loadDist(baseDir)])
  const damaged = new Map([...v2.files].map(([k, v]) => [k, new Uint8Array(v)] as const))
  const largest = [...damaged].filter(([k]) => k !== INDEX_PATH).sort((a, b) => b[1].length - a[1].length)[0]![1]
  largest[largest.length >> 1] = largest[largest.length >> 1]! ^ 1
  const raw = [...newDist.values()].reduce((n, b) => n + b.length, 0)
  console.log(`\n## ${name}: ${newDist.size} files, ${kb(raw)} KiB raw, deltas ${decodeIndex(v2.files.get(INDEX_PATH)!).deltas.map((d) => kb(d.size)).join(" + ") || "none"} KiB, index ${kb(v2.objects.get(`${INDEX_PATH}.br`)!.length)} KiB\n\n| scenario | link | method | ok | ms median (range) | wire KiB |\n|---|---|---|---|---|---|`)
  for (const link of LINKS) {
    await scenario("install", link, v2, NONE, [{}])
    await scenario("update", link, v2, v1.files, [{}])
  }
  const mid = LINKS[1]!
  await scenario("repair 1 flipped bit on disk", mid, v2, damaged, [{}])
  await scenario("install, mirror 1 flips a bit per 100 kB, mirror 2 honest", mid, v2, NONE, [{ corruptEvery: 100_000 }, {}])
  await scenario("install, both mirrors flip a bit per 200 kB", mid, v2, NONE, [{ corruptEvery: 200_000 }, { corruptEvery: 200_000 }])
  await scenario("install, only mirror cuts every 150 kB", mid, v2, NONE, [{ cutAfter: 150_000 }])
  await scenario("negative control: only mirror flips a bit per 1 kB", mid, v2, NONE, [{ corruptEvery: 1_000 }])
}
